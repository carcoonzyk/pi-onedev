/**
 * 守卫：**脱敏接线的全域 census**（pi-onedev#173 轮 4 / P1-1 的成因）。
 *
 * 病史：轮 3 的 review 结论是「脱敏这条轴没有扫描器（靠人切，靠人看）」。当时的形态是
 * `createSessionHandlers(store, facts, redact = (text) => text)`：缺省值把凭证原样送上线缆，
 * 而**没有任何测试**会因为"少传一个参数"而红。行为用例只能守住已被覆盖的调用点；漏掉的
 * 调用点、退回的缺省值、新加的 fail-open 默认都静默合入。
 *
 * 本守卫判的是**结构事实**（与仓库既有 census 守卫同源）：
 *  1. **扫描域** = 递归 `src/**\/*.ts`（生产事实域），有地板与域外反证；
 *  2. **恒等脱敏件 census**：形如 `(text: string) => text` / `(t) => t` 的`默认脱敏`只允许
 *     出现在**骨架层** `src/uds/server.ts`（那里没有凭证来源，生产入口必须显式注入，且有
 *     行为守卫 `test/session-me-redaction.test.ts` 的两条 daemon 用例覆盖）；其它任何位置出现
 *     ⇒ 红（这正是 P1-1 的原形态）；
 *  3. **错误帧构造点 census**：`createProtocolServer(...)` 的每个**生产**构造点都必须显式传
 *     `redact`（当前恰好 1 处：`src/daemon/runtime.ts`）。
 *
 * 🔴 防空集恒真：域大小有地板，且"不存在的件名"必须解析为空集（扫描器不是恒真匹配）。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "..", "..", "src");

/** 骨架层：没有凭证来源，"不脱敏"是它的合法缺省（生产入口必须显式注入）。 */
const SKELETON = "src/uds/server.ts";

function scanSources(): Array<{ rel: string; text: string }> {
	const entries = readdirSync(SRC, { recursive: true, withFileTypes: true });
	const out: Array<{ rel: string; text: string }> = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
		const abs = path.join(entry.parentPath, entry.name);
		out.push({
			rel: path.relative(path.resolve(SRC, ".."), abs).split(path.sep).join("/"),
			text: readFileSync(abs, "utf8"),
		});
	}
	return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const SOURCES = scanSources();

/** 注释不算判据（否则文档里的反例会让守卫自己红）。 */
function codeOf(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * 恒等脱敏的**形态**：参数名 `text`/`t`，函数体就是回传该参数。
 * 窄到这两个参数名是刻意的：`(p) => p`、`(r) => r` 之类是 map/filter 回调，不是脱敏件。
 */
const IDENTITY_MASK = /\(\s*(text|t)(?:\s*:\s*string)?\s*\)(?:\s*:\s*[^=)]+)?\s*=>\s*\1\b/g;

/** 返回"含恒等脱敏件的文件"清单（每个文件只记一次；同文件多次也记一次，便于阅读）。 */
function identityMaskSites(sources: Array<{ rel: string; text: string }> = SOURCES): string[] {
	const out: string[] = [];
	for (const file of sources)
		for (const _hit of codeOf(file.text).matchAll(IDENTITY_MASK)) {
			out.push(file.rel);
		}
	return [...new Set(out)].sort();
}

/**
 * `createProtocolServer` 的构造点：每个站点从自己的调用起点切到**下一个**调用起点，
 * 因此"某个站点漏传 redact"不会被相邻站点的 redact 顶替（窗口不重叠、不越界）。
 */
function wireServerSites(
	sources: Array<{ rel: string; text: string }> = SOURCES
): Array<{ rel: string; hasRedact: boolean }> {
	const marker = "createProtocolServer(";
	const out: Array<{ rel: string; hasRedact: boolean }> = [];
	for (const file of sources) {
		// 定义点本身不算构造点（`export async function createProtocolServer(`）。
		const code = codeOf(file.text).replace(
			/export\s+async\s+function\s+createProtocolServer\s*\(/g,
			"export async function createProtocolServer_DEFINITION("
		);
		let from = 0;
		for (;;) {
			const at = code.indexOf(marker, from);
			if (at < 0) break;
			const next = code.indexOf(marker, at + marker.length);
			const window = code.slice(at, next < 0 ? undefined : next);
			// 传参形态两种都算：`redact: mask`（键值）与 `redact,`（简写属性）。
			out.push({ rel: file.rel, hasRedact: /\bredact\b/.test(window) });
			if (next < 0) break;
			from = next;
		}
	}
	return out;
}

describe("guard: 脱敏接线的全域 census（#173 轮 4 / P1-1）", () => {
	it("扫描域 == 生产事实域（递归 src，不是手写单路径）", () => {
		expect(SOURCES.length).toBeGreaterThanOrEqual(90);
		const rels = SOURCES.map((f) => f.rel);
		expect(rels).toContain(SKELETON);
		expect(rels).toContain("src/client.ts");
		expect(rels).toContain("src/sessions/handlers.ts");
	});

	it("扫描器不会恒真：不含目标形态的合成源解析为空集", () => {
		const clean = [{ rel: "src/zz-clean.ts", text: "export const x = (p) => p;" }];
		expect(identityMaskSites(clean)).toEqual([]);
		expect(wireServerSites([{ rel: "src/zz-clean.ts", text: "const y = 1;" }])).toEqual([]);
	});

	it("恒等脱敏件只允许在骨架层出现（P1-1 的原形态：缺省 `(text) => text`）", () => {
		expect(identityMaskSites()).toEqual([SKELETON]);
	});

	it("负控：把恒等脱敏塞进任何生产文件都必须被抓到", () => {
		const bad = [
			// 带返回类型标注的形态（P1-1 的原形态就是这种：参数默认值里有 `: string`）。
			{ rel: "src/sessions/handlers.ts", text: "redact ?? ((text: string): string => text)" },
			{ rel: "src/daemon/log.ts", text: "mask: (t) => t," },
			// 负控之负控：普通 map 回调不是脱敏件（参数名不在 text/t 之内）。
			{ rel: "src/zz-map.ts", text: "items.map((p): string => p)" },
		];
		expect(identityMaskSites(bad)).toEqual(["src/daemon/log.ts", "src/sessions/handlers.ts"]);
	});

	it("每个生产 createProtocolServer 构造点都显式传 redact（错误帧必须脱敏）", () => {
		const sites = wireServerSites();
		// 当前恰好一处：daemon 的装配点。新增站点必须一并接上 redact，否则这里会红。
		expect(sites).toEqual([{ rel: "src/daemon/runtime.ts", hasRedact: true }]);
	});

	it("负控：构造点漏传 redact ⇒ 被点名（相邻站点的 redact 不得替它背书）", () => {
		const file = {
			rel: "src/zz-two-sites.ts",
			text: [
				"const a = await createProtocolServer({ socketPath, handlers });",
				"const b = await createProtocolServer({ socketPath, handlers, redact });",
			].join("\n"),
		};
		expect(wireServerSites([file])).toEqual([
			{ rel: "src/zz-two-sites.ts", hasRedact: false },
			{ rel: "src/zz-two-sites.ts", hasRedact: true },
		]);
	});
});
