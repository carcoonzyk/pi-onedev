/**
 * 守卫：**叶级词面**（pi-onedev#220 = P4 尺子的仓内接线与防退化）。
 *
 * 判据仓内自持（`scripts/lib/leaf-wording.mjs`，零外部检出依赖）：输入是**生产字节**
 * （`register(api)` 真跑一遍截获的清单 + 工具描述），变异逐条独立红（见下）。
 *
 * ---------------------------------------------------------------------------
 * Teeth Control（每条变异各自红，禁止一红全红）
 * ---------------------------------------------------------------------------
 * M1 摘掉叶的 ASCII 词 ⇒ 只出 `leaf/keywords-no-ascii`；
 * M2 描述首句无中文/无句号 ⇒ 只出 `leaf/lead-clause`；
 * M3 把工具名当入口词 ⇒ 只出 `keywords/tool-name`；
 * M4 删一个叶槽 ⇒ 只出 `leafKeywords/missing`；
 * M5 空词表 ⇒ 只出 `leafKeywords/empty`；
 * M6 幽灵叶槽 ⇒ 只出 `leafKeywords/ghost`；
 * M7 App 词面缺纯 ASCII ⇒ 只出 `app/keywords-no-ascii`；
 * M8 重复入口词 ⇒ 只出 `keywords/duplicate`。
 * 断言用**编码数组全等**而不是 `toContain`：多红一条（判据互相污染）也算红。
 *
 * CLI 侧另有两条：真仓输出 P4 行且 `4/4 谓词通过`；缺 `dist/` ⇒ exit 2
 * `SURFACE: INPUT RED`（「判据缺席」不许静默跳过）。
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

/** 只读夹具：复制真 golden / 举证表 / 声明面，不含 `dist`（P4 的构建产物前置）。 */
function fixture(): string {
	const root = mkdtempSync(path.join(tmpdir(), "pi-onedev-wording-"));
	fixtures.push(root);
	for (const rel of [
		"test/support/tool-surface-golden.json",
		"test/support/tool-surface-evidence.json",
		"src/app-drawer.ts",
	]) {
		const dest = path.join(root, rel);
		mkdirSync(path.dirname(dest), { recursive: true });
		cpSync(path.join(REPO_ROOT, rel), dest);
	}
	return root;
}

function runScript(args: string[]) {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

let input: WordingInput;
beforeAll(async () => {
	input = await captureWording();
});

describe("真实仓：10 叶词面全绿（App + 10 叶，判据仓内自持）", () => {
	it("judgeWording 零 problem，且 10 叶槽与注册面同域", () => {
		const problems = judgeWording(input);
		expect(problems, problems.join("\n")).toEqual([]);
		expect(Object.keys(input.manifest.leafKeywords ?? {}).sort()).toEqual(
			[...input.toolNames].sort()
		);
		expect(input.toolNames).toHaveLength(10);
	});

	it("每叶 ≥1 条纯 ASCII 入口词 + ≥1 条中文入口词（全域扫描不抽样）", () => {
		const han = /\p{Script=Han}/u;
		const ascii = /^[\x20-\x7e]+$/;
		for (const [tool, words] of Object.entries(input.manifest.leafKeywords ?? {})) {
			expect(
				words.filter((word) => ascii.test(word)),
				`叶 ${tool} 缺纯 ASCII 入口词`
			).not.toEqual([]);
			expect(
				words.filter((word) => han.test(word)),
				`叶 ${tool} 缺中文入口词`
			).not.toEqual([]);
		}
	});
});

describe("Teeth Control：每类变异各自独立红（编码数组全等，不用 toContain）", () => {
	const clone = (): WordingInput => JSON.parse(JSON.stringify(input)) as WordingInput;
	const codes = (mutated: WordingInput): string[] =>
		judgeWording(mutated).map((problem) => problem.split(" ")[0]);

	it("M1 摘掉 onedev_attach 的 ASCII 词 ⇒ 只出 leaf/keywords-no-ascii", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_attach: ["附件", "上传", "下载链接"],
		};
		expect(codes(mutated)).toEqual(["leaf/keywords-no-ascii"]);
	});

	it("M2 描述首句无中文 ⇒ 只出 leaf/lead-clause", () => {
		const mutated = clone();
		mutated.leafSummaries.onedev_comment = "onedev_comment(action[, ...]) - comment ledger.";
		expect(codes(mutated)).toEqual(["leaf/lead-clause"]);
	});

	it("M3 把工具名当入口词 ⇒ 只出 keywords/tool-name", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_issue: [...(mutated.manifest.leafKeywords?.onedev_issue ?? []), "onedev_issue"],
		};
		expect(codes(mutated)).toEqual(["keywords/tool-name"]);
	});

	it("M4 删掉一个叶槽 ⇒ 只出 leafKeywords/missing", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = Object.fromEntries(
			Object.entries(mutated.manifest.leafKeywords ?? {}).filter(([name]) => name !== "onedev_meta")
		);
		expect(codes(mutated)).toEqual(["leafKeywords/missing"]);
	});

	it("M5 空词表 ⇒ 只出 leafKeywords/empty", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_build: [],
		};
		expect(codes(mutated)).toEqual(["leafKeywords/empty"]);
	});

	it("M6 幽灵叶槽 ⇒ 只出 leafKeywords/ghost", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_legacy: ["旧工具", "legacy"],
		};
		expect(codes(mutated)).toEqual(["leafKeywords/ghost"]);
	});

	it("M7 App 词面缺纯 ASCII ⇒ 只出 app/keywords-no-ascii", () => {
		const mutated = clone();
		mutated.manifest.keywords = ["工单", "子母工单"];
		expect(codes(mutated)).toEqual(["app/keywords-no-ascii"]);
	});

	it("M8 重复入口词 ⇒ 只出 keywords/duplicate", () => {
		const mutated = clone();
		mutated.manifest.leafKeywords = {
			...(mutated.manifest.leafKeywords ?? {}),
			onedev_pull: [...(mutated.manifest.leafKeywords?.onedev_pull ?? []), "PR"],
		};
		expect(codes(mutated)).toEqual(["keywords/duplicate"]);
	});

	it("还原即回绿：真仓输入未被任何变异污染（原子还原）", () => {
		expect(judgeWording(input)).toEqual([]);
	});
});

describe("CLI 接线：P4 进 lint:surface，前置缺席不静默跳过", () => {
	it("真仓：输出 P4 行 + `4/4 谓词通过`，exit 0", () => {
		const r = runScript([]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("✓ P4 叶级词面");
		expect(r.out).toContain("SURFACE: GREEN（4/4 谓词通过");
	});

	it("🔴 夹具缺 dist/ ⇒ exit 2 `SURFACE: INPUT RED` 并点名构建产物", () => {
		const root = fixture();
		const r = runScript(["--root", root]);
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SURFACE: INPUT RED");
		expect(r.out).toContain("先跑 npm run build");
	});
});
