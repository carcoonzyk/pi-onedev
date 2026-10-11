/**
 * 守卫：4 个现代化 `onedev_*` 工具的**注册面 golden 全等**（pi-onedev#54 现代化收敛）。
 *
 * 契约：
 *   - onedev_issue   (Tier-1 核心中枢)
 *   - onedev_comment (Tier-1 留痕中枢)
 *   - onedev_ready   (Tier-1 前沿探针)
 *   - onedev_act     (Tier-2 统一平台操作聚合)
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
	snapshotProblems,
} from "../support/tool-surface-snapshot.js";

/** 注册序（数组下标即契约）：issue→comment→ready→act */
const IDX = {
	issue: 0,
	comment: 1,
	ready: 2,
	act: 3,
} as const;

const golden = parseGoldenSnapshot(
	readFileSync(new URL("../support/tool-surface-golden.json", import.meta.url), "utf8"),
	"test/support/tool-surface-golden.json"
);
const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);

/** 夹具：深拷贝一份快照再施加一处变异（不碰真实注册面）。 */
function mutated(mutate: (s: ToolSurfaceSnapshot) => void): ToolSurfaceSnapshot {
	const clone = structuredClone(golden);
	mutate(clone);
	return clone;
}

/** 差异必须非空，且至少有一条落在期望路径上（证明抓到的是**那一处**）。 */
function expectCaught(snapshot: ToolSurfaceSnapshot, pathPrefix: string) {
	const diff = diffToolSurfaceSnapshot(snapshot, golden);
	expect(diff.length, `变异未被捕获：${pathPrefix}`).toBeGreaterThan(0);
	expect(
		diff.some((d) => d.startsWith(pathPrefix)),
		`差异未落在 ${pathPrefix}（实际：${JSON.stringify(diff)}）`
	).toBe(true);
}

describe("guard: 工具注册面 golden 全等（pi-onedev#54）", () => {
	it("注册面与 golden 逐字段全等（含注册顺序，禁止 sort）", () => {
		expect(diffToolSurfaceSnapshot(actual, golden)).toEqual([]);
	});

	it("实际快照与 golden 各自合法：非空 + parameters 非空壳（防空集恒真 / 防 JSON 归一掏空）", () => {
		expect(snapshotProblems(actual)).toEqual([]);
		expect(snapshotProblems(golden)).toEqual([]);
		expect(actual.tools).toHaveLength(4);
		expect(golden.tools).toHaveLength(4);
	});

	it("golden 的 name 序列 == tool-surface.ts 真相源（单改 golden 蒙混不过）", () => {
		expect(golden.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(actual.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
	});

	it("🔴 反证 · M2 篡改 label 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.issue].label = "OneDev Issue Modified";
			}),
			`tools[${IDX.issue}].label`
		);
	});

	it("🔴 反证 · M4 篡改 description 文案必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.comment].description = "totally different description";
			}),
			`tools[${IDX.comment}].description`
		);
	});

	it("🔴 反证 · M5 篡改 promptSnippet 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.ready].promptSnippet = "totally different snippet";
			}),
			`tools[${IDX.ready}].promptSnippet`
		);
	});

	it("🔴 反证 · M6 调换注册顺序（ready ↔ act）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.ready];
				s.tools[IDX.ready] = s.tools[IDX.act];
				s.tools[IDX.act] = a;
			}),
			`tools[${IDX.ready}].name`
		);
	});

	it("🔴 反证 · M11 execute 加第三个形参必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.act].executeArity = 3;
			}),
			`tools[${IDX.act}].executeArity`
		);
	});

	it("🔴 反证 · M3b 只改 schema 内部 description（键数不变）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const limit = s.tools[IDX.act].parameters.properties as Record<string, unknown>;
				(limit.limit as Record<string, unknown>).description = "MAX HITS RENAMED";
			}),
			`tools[${IDX.act}].parameters.properties.limit.description`
		);
	});

	it("🔴 反证 · M3c 注入一个全新可选参数必须判红", () => {
		expectCaught(
			mutated((s) => {
				const props = s.tools[IDX.issue].parameters.properties as Record<string, unknown>;
				props.injectedBypass = { type: "boolean", description: "injected" };
			}),
			`tools[${IDX.issue}].parameters.properties.injectedBypass`
		);
	});

	it("🔴 反证 · 空快照（工具全被摘掉）必须判红而不是 [] === [] 恒绿", () => {
		expect(snapshotProblems({ tools: [] }).length).toBeGreaterThan(0);
		expect(diffToolSurfaceSnapshot({ tools: [] }, golden).length).toBeGreaterThan(0);
	});
});
