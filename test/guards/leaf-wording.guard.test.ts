/**
 * 守卫：**叶级词面**（pi-onedev#220 = 叶级 `scentOf` 尺子的仓内接线与防退化）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这条守卫必须存在
 * ---------------------------------------------------------------------------
 * `pi-onedev#201` 的「本地词面零违规」只在 **App 级**成立：`#215` 落地的 8 项 `leafKeywords`
 * 全中文（R3/no-ascii 6 条），6 条首句动作词（留痕 / 探明 / 自省 / 规划 …）不在词表里
 * （R1/no-verb），而 `onedev_pull` 的 ok 是「（query/limit）」被子串救活的**假通过**。
 * 票面 DoD：仓内补**可编译防退化守卫**（叶级词面断言，变异必红）——本文件就是那条守卫：
 * 判据不复制（`scentOf` 从抽屉现取，见 `scripts/lib/drawer-judge.mjs`），输入是**生产字节**
 * （`register(api)` 真跑一遍截获的清单 + 工具描述首句），变异逐条独立红（见下）。
 *
 * ---------------------------------------------------------------------------
 * Teeth Control（每条变异各自红，禁止一红全红）
 * ---------------------------------------------------------------------------
 * M1 摘掉叶的 ASCII 词 ⇒ 只出 `leaf/R3/no-ascii`（R1 不响）；
 * M2 把首句动作词改回「留痕」⇒ 只出 `leaf/R1/no-verb`（R3 不响）；
 * M3 把工具名当入口词 ⇒ 只出 `keywords/tool-name`；
 * M4 删一个叶槽 ⇒ 只出 `leafKeywords/missing`；
 * M5 空词表 ⇒ 出 `leafKeywords/empty` + `leaf/R3/no-keywords`（空集合不许恒真）。
 * 断言用**编码数组全等**而不是 `toContain`：多红一条（判据互相污染）也算红。
 *
 * CLI 侧另有两条：真仓输出 P4 行且 `4/4 谓词通过`；缺 `dist/` / 缺抽屉检出 ⇒ exit 2
 * `SURFACE: INPUT RED`（「判据缺席」不许静默跳过）。
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadDrawerScent, locateDrawer } from "../../scripts/lib/drawer-judge.mjs";
import { judgeWording } from "../../scripts/lib/leaf-wording.mjs";
import register from "../../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts/lint-surface.mjs");
const BRIDGE_SYMBOL = Symbol.for("pi-app-drawer.v1");

interface WordingInput {
	manifest: {
		id?: string;
		summary?: string;
		keywords?: string[];
		tools?: string[];
		leafKeywords?: Record<string, string[]>;
	};
	leafSummaries: Record<string, string>;
	toolNames: string[];
}

/** 真跑 `register(api)`：清单走假桥截获，工具描述走 `registerTool` 截获（生产字节）。 */
async function captureWording(): Promise<WordingInput> {
	const tools: Array<{ name?: string; description?: string }> = [];
	const api = {
		on: () => () => undefined,
		registerTool: (definition: { name?: string; description?: string }) => {
			tools.push(definition);
		},
		registerCommand: () => undefined,
	};
	const seen: WordingInput["manifest"][] = [];
	const host = globalThis as unknown as Record<symbol, unknown>;
	const saved = host[BRIDGE_SYMBOL];
	host[BRIDGE_SYMBOL] = {
		version: 1,
		isClaimed: () => true,
		registerApp: (input: WordingInput["manifest"]) => {
			seen.push(input);
			return { status: "delivered", deliveries: 1 };
		},
	};
	try {
		await register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
	} finally {
		host[BRIDGE_SYMBOL] = saved;
	}
	expect(seen, "清单必须恰好上架一次（双相幂等）").toHaveLength(1);
	return {
		manifest: seen[0] ?? {},
		leafSummaries: Object.fromEntries(
			tools.map((tool) => [String(tool.name), String(tool.description ?? "")])
		),
		toolNames: tools.map((tool) => String(tool.name)),
	};
}

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** 只读夹具：复制真 golden / 举证表 / 声明面，可选择性不放 `dist`（P4 的构建产物前置）。 */
function fixture(options: { withDist?: boolean } = {}): { root: string; home: string } {
	const base = mkdtempSync(path.join(tmpdir(), "pi-onedev-wording-"));
	fixtures.push(base);
	const root = path.join(base, "repo");
	const home = path.join(base, "home");
	for (const rel of [
		"test/support/tool-surface-golden.json",
		"test/support/tool-surface-evidence.json",
		"src/app-drawer.ts",
	]) {
		const dest = path.join(root, rel);
		mkdirSync(path.dirname(dest), { recursive: true });
		cpSync(path.join(REPO_ROOT, rel), dest);
	}
	mkdirSync(home, { recursive: true });
	if (options.withDist === true) {
		cpSync(path.join(REPO_ROOT, "dist"), path.join(root, "dist"), { recursive: true });
	}
	return { root, home };
}

function runScript(args: string[], options: { home?: string } = {}) {
	const env = {
		...process.env,
		PI_APP_DRAWER_ROOT: "",
		...(options.home ? { HOME: options.home } : {}),
	};
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env,
	});
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** 抽屉判据 + 真仓输入（模块级只加载一次；缺抽屉即**失败**，不是 skip）。 */
let scent: {
	scentOf: (target: unknown) => { level: string; reasons: Array<{ code: string }> };
	SCENT_VERBS: readonly string[];
};
let input: WordingInput;

beforeAll(async () => {
	const drawerRoot = locateDrawer(REPO_ROOT, undefined);
	if (drawerRoot === undefined) {
		throw new Error(
			"找不到 pi-app-drawer 检出：R1–R4 的词表只住在抽屉（本仓禁止复制）。设 PI_APP_DRAWER_ROOT 或把抽屉放在同族仓目录"
		);
	}
	const loaded = await loadDrawerScent(drawerRoot);
	// SAFETY: 抽屉 `scent.ts` 的导出形状由 `loadDrawerScent` 里那一处 `typeof === "function"` 校验兜住。
	scent = loaded.module as unknown as typeof scent;
	input = await captureWording();
});

describe("真实仓：9 叶词面 P0 口径全绿（App + 9 叶 R1–R4）", () => {
	it("judgeWording 零 problem，且 9 叶槽与注册面同域", () => {
		const problems = judgeWording({ ...input, scent });
		expect(problems, problems.join("\n")).toEqual([]);
		expect(Object.keys(input.manifest.leafKeywords ?? {}).sort()).toEqual(
			[...input.toolNames].sort()
		);
		expect(input.toolNames).toHaveLength(9);
		// 判据来自抽屉现役词表（不写死数字：词表扩展不该让本守卫红）。
		expect(scent.SCENT_VERBS.length).toBeGreaterThan(0);
	});

	it("每叶 ≥1 条纯 ASCII 入口词（R3 的双语面，全域扫描不抽样）", () => {
		const ascii = /^[\x20-\x7e]+$/;
		for (const [tool, words] of Object.entries(input.manifest.leafKeywords ?? {})) {
			expect(
				words.filter((word) => ascii.test(word)),
				`叶 ${tool} 缺纯 ASCII 入口词`
			).not.toEqual([]);
		}
	});
});

describe("Teeth Control：五类变异各自独立红（编码数组全等，不用 toContain）", () => {
	const clone = (): WordingInput => JSON.parse(JSON.stringify(input)) as WordingInput;
	const codes = (mutated: WordingInput): string[] =>
		judgeWording({ ...mutated, scent }).map((problem) => problem.split(" ")[0]);

	it("M1 摘掉 onedev_attach 的 ASCII 词 ⇒ 只出 leaf/R3/no-ascii", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_attach: ["附件", "上传", "下载链接"],
		};
		expect(codes(mutated)).toEqual(["leaf/R3/no-ascii"]);
	});

	it("M2 首句动作词改回「留痕」⇒ 只出 leaf/R1/no-verb", () => {
		const mutated = clone();
		mutated.leafSummaries.onedev_comment =
			"onedev_comment(action[, ...]) — OneDev 工单留痕中枢。action: add | list | edit | delete";
		expect(codes(mutated)).toEqual(["leaf/R1/no-verb"]);
	});

	it("M3 把工具名当入口词 ⇒ 只出 keywords/tool-name", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_issue: [...(mutated.manifest.leafKeywords?.onedev_issue ?? []), "onedev_issue"],
		};
		expect(codes(mutated)).toEqual(["keywords/tool-name"]);
	});

	it("M4 删掉一个叶槽 ⇒ 只出 leafKeywords/missing（幽灵/缺口两个方向）", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = Object.fromEntries(
			Object.entries(mutated.manifest.leafKeywords ?? {}).filter(([name]) => name !== "onedev_meta")
		);
		expect(codes(mutated)).toEqual(["leafKeywords/missing"]);
	});

	it("M5 空词表 ⇒ 出 leafKeywords/empty + leaf/R3/no-keywords（空集不许恒真）", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_build: [],
		};
		expect(codes(mutated)).toEqual(["leafKeywords/empty", "leaf/R3/no-keywords"]);
	});

	it("还原即回绿：真仓输入未被任何变异污染（原子还原）", () => {
		expect(judgeWording({ ...input, scent })).toEqual([]);
	});
});

describe("CLI 接线：P4 进 lint:surface，且前置缺席不静默跳过", () => {
	it("真仓：输出 P4 行 + `4/4 谓词通过`，exit 0", () => {
		const r = runScript([]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("✓ P4 叶级词面");
		expect(r.out).toContain("SURFACE: GREEN（4/4 谓词通过");
	});

	it("🔴 夹具缺 dist/ ⇒ exit 2 `SURFACE: INPUT RED` 并点名构建产物", () => {
		const { root, home } = fixture();
		const r = runScript(["--root", root], { home });
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SURFACE: INPUT RED");
		expect(r.out).toContain("先跑 npm run build");
	});

	it("🔴 夹具无抽屉检出 ⇒ exit 2 `SURFACE: INPUT RED`（词表缺席不许当绿）", () => {
		const { root, home } = fixture({ withDist: true });
		const r = runScript(["--root", root], { home });
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SURFACE: INPUT RED");
		expect(r.out).toContain("pi-app-drawer");
	});
});
