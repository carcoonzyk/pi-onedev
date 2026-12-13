/**
 * 守卫：**死工具名不得出现在运行期教学面**（pi-onedev#214；病历来自 `#54` / `#83`）。
 *
 * ---------------------------------------------------------------------------
 * 要拦的形态
 * ---------------------------------------------------------------------------
 * 工具改名/搬家后，**错误 hint** 仍把人指到旧名。它不会让任何用例红 —— 因为 hint 是散文，
 * 而散文没有判据；后果是下一个会话照着 hint 调用一个不存在的工具（`#54` 的病历正是
 * "文档教一套不存在的 API ⇒ 伪造调用 / 绕道 REST"）。pi-onedev#214 把 `onedev_act` 硬切后，
 * 3 个文件里的 5 处 hint 正是这个形态（字段池自省 ×3、迭代列表 ×2）。
 *
 * ---------------------------------------------------------------------------
 * 两条判据（静态 + 运行期），都必须能被"改回一处 hint"打红
 * ---------------------------------------------------------------------------
 * 1. **静态**：`src` 下全部 `.ts` 的**非注释**文本里 `onedev_act(` 零命中。
 *    注释/历史叙述（"从 `onedev_act` 回并"这种）**不算** —— 判据钉在**调用形态**上。
 *    声明式挂账：**已清零**（`pi-onedev#201` 全景审查 B1 回修把 `src/protocol.ts` 的
 *    `onedev_act(action:"claim")` 换成新家 `onedev_issue(action:"claim")`，字节账重钉 1080 B，
 *    见 `protocol-face.guard.test.ts`）。判据随之覆盖 `src` **全域**，没有豁免文件。
 * 2. **运行期**（真实 `run()` 信封，不是 grep 常量）：
 *    - `fields` 形状拒绝 ⇒ hint 含 `onedev_meta`、不含 `onedev_act`；
 *    - `iterations` 入参拒绝 ⇒ hint 含 `onedev_plan`、不含 `onedev_act`。
 *
 * 变异靶点（评审可复现）：把任一处 hint 改回 `onedev_act({...})` ⇒ 静态判红；
 * 只把 `SCHEMA_HINT` 改回而静态豁免误伤时，运行期那两条仍会红（双保险）。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import type { OneDevClient } from "../../src/client.js";
import { SCHEMA_HINT } from "../../src/issues/field-errors.js";
import { assertFieldsShape } from "../../src/issues/field-shape.js";
import { setIssueIterations } from "../../src/iterations.js";
import { run } from "../../src/tool-runtime.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SRC_ROOT = path.join(REPO_ROOT, "src");

/**
 * 声明式挂账：**已清零**（唯一一条 `src/protocol.ts` 已在 pi-onedev#201 回修 B1 清偿）。
 * 保留空表而不是删掉机制：判据要求"挂账表为空"，想再豁免文件必须显式登记并给理由。
 */
const DECLARED_DEBT: readonly { rel: string; reason: string }[] = [];

/** 非注释文本里的**调用形态**：`onedev_act(`（历史叙述 `onedev_act` 后不带 `(` 不算）。 */
const DEAD_CALL = /onedev_act\s*\(/;

/**
 * 去注释（保留字符串字面量里的文本 —— hint 就住在字符串里，剥掉它等于把判据挖空）。
 * 口径与 `test/support/tool-surface-snapshot.ts` 的 executeDigest 归一一致：
 * 块注释整段去掉；行注释只去掉**非紧邻 `:`** 的 `//`（避免吃掉 `https://`）。
 */
function stripComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** 一份源码文本里的死工具调用命中数（纯函数，供真实树与合成夹具共用）。 */
function deadCallHits(text: string): number {
	return [...stripComments(text).matchAll(new RegExp(DEAD_CALL.source, "g"))].length;
}

/** 递归收集 `dir` 下的 `.ts`（相对仓根的 posix 路径）。 */
function tsFilesUnder(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".ts"))
				out.push(path.relative(REPO_ROOT, full).split(path.sep).join("/"));
		}
	};
	walk(dir);
	return out;
}

const SRC_FILES = tsFilesUnder(SRC_ROOT);
const DEBT_RELS = new Set(DECLARED_DEBT.map((d) => d.rel));

describe("静态：src 的非注释文本里没有 onedev_act( 调用形态", () => {
	it("扫描域非空（防空集恒真），且命中清单为空", () => {
		expect(SRC_FILES.length).toBeGreaterThanOrEqual(100);
		const hits = SRC_FILES.filter((rel) => !DEBT_RELS.has(rel)).filter(
			(rel) => deadCallHits(readFileSync(path.join(REPO_ROOT, rel), "utf8")) > 0
		);
		expect(hits, `这些文件仍教 onedev_act(...)：${hits.join("、")}`).toEqual([]);
	});

	it("扫描器有鉴别力：字符串里的调用抓得到，注释里的豁免（哨兵/注释/裸名各自可判）", () => {
		// ① 字符串常量里的调用形态 ⇒ 抓到（hint 就住在这里）。
		expect(deadCallHits(`const hint = 'onedev_act({action:"schema"}) 可读出字段池';`)).toBe(1);
		// ② 行注释 / 块注释里的同一形态 ⇒ 豁免（历史叙述不算教学）。
		expect(deadCallHits(`// onedev_act({action:"pulls"})\nconst a = 1;`)).toBe(0);
		expect(deadCallHits(`/* onedev_act({action:"pulls"}) */ const a = 1;`)).toBe(0);
		// ③ 只有裸名、没有调用括号 ⇒ 豁免（"从 onedev_act 回并"这类历史叙述）。
		expect(deadCallHits(`const s = "从 onedev_act 回并到 onedev_issue";`)).toBe(0);
		// ④ 别的工具名不受影响。
		expect(deadCallHits(`const s = 'onedev_meta({action:"schema"})';`)).toBe(0);
	});

	it("声明式挂账已清零：src/protocol.ts 现在也在扫描域内（清偿是可核对的事实）", () => {
		expect(DECLARED_DEBT).toEqual([]);
		expect(SRC_FILES).toContain("src/protocol.ts");
		expect(deadCallHits(readFileSync(path.join(REPO_ROOT, "src/protocol.ts"), "utf8"))).toBe(0);
		for (const debt of DECLARED_DEBT) {
			expect(SRC_FILES).toContain(debt.rel);
			expect(SRC_FILES.filter((rel) => rel === debt.rel)).toHaveLength(1);
			expect(debt.reason.length, `${debt.rel} 的挂账理由不能为空`).toBeGreaterThan(10);
			const text = readFileSync(path.join(REPO_ROOT, debt.rel), "utf8");
			expect(
				deadCallHits(text),
				`${debt.rel} 已不再教旧教法 ⇒ 把这条从 DECLARED_DEBT 移入扫描域（${debt.reason}）`
			).toBeGreaterThan(0);
		}
		// 挂账与扫描域不相交（不许用"整类文件都不扫"来换绿）。
		expect(SRC_FILES.filter((rel) => DEBT_RELS.has(rel)).length).toBe(DECLARED_DEBT.length);
	});
});

/** 跑一次 `run()` 并把错误信封解出来（生产出口就是这一条，不自己拼信封）。 */
async function envelopeOf(fn: () => Promise<string>): Promise<Record<string, unknown>> {
	const result = await run(fn);
	return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe("运行期：错误 hint 指向活工具（真实 run() 信封）", () => {
	it("fields 形状拒绝 ⇒ VALIDATION + hint 指 onedev_meta，且不含 onedev_act", async () => {
		const envelope = await envelopeOf(async () => {
			assertFieldsShape({});
			return "unreachable";
		});
		expect(envelope.status).toBe("error");
		expect(envelope.code).toBe("VALIDATION");
		const hint = String(envelope.hint);
		expect(hint).toContain("onedev_meta");
		expect(hint).toContain("schemaAction");
		expect(hint).not.toContain("onedev_act");
		// 单源：字段形状拒绝用的就是 SCHEMA_HINT 常量（不是第二份文案）。
		expect(hint).toBe(SCHEMA_HINT);
	});

	it("iterations 入参拒绝 ⇒ VALIDATION + hint 指 onedev_plan，且不含 onedev_act", async () => {
		const envelope = await envelopeOf(async () => {
			// 零 HTTP 前置：非法 id 在任何请求之前就被拒（cli 不会被用到 ⇒ 空壳可传）。
			await setIssueIterations({} as unknown as OneDevClient, {
				ref: "demo/proj#1",
				iterationIds: [0],
			});
			return "unreachable";
		});
		expect(envelope.status).toBe("error");
		expect(envelope.code).toBe("VALIDATION");
		const hint = String(envelope.hint);
		expect(hint).toContain("onedev_plan");
		expect(hint).toContain("iterations");
		expect(hint).not.toContain("onedev_act");
	});
});
