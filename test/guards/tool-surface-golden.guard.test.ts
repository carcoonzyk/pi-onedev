/**
 * 守卫：11 个 `onedev_*` 工具的**注册面 golden 全等**（pi-onedev#45；reviewer F1/F2）。
 *
 * ---------------------------------------------------------------------------
 * 焊死的契约（ADR §2.2 / §2.3 + `src/index.ts` 头注「注册顺序即工具面契约的一部分」）
 * ---------------------------------------------------------------------------
 * 逐字冻结 6 个字段：`name` / `label` / `description` / `promptSnippet` /
 * `parameters`（**完整 JSON Schema**）/ `executeArity`，**按注册顺序**（数组下标即注册序，
 * 比对**禁止 sort**——`sort()` 抹掉顺序正是原守卫放过 M6 的原因）。
 *
 * 变更流程：改工具面 = 有意契约变更 ⇒ 必须**同一次提交**更新
 * `test/support/tool-surface-golden.json`，并在 PR/工单里写明理由。golden 不是"随手刷新"
 * 的快照，它是契约的载体。
 *
 * 抗自证设计（三重，缺一即可能被单点绕过）：
 *   ① 与 golden **深全等**（`diffToolSurfaceSnapshot` 空 = 一致）；
 *   ② golden 的 name 序列必须与 `src/tool-surface.ts`（#43 的**独立**真相源）一致
 *      —— 只改 golden 不改真相源 ⇒ 红；
 *   ③ 🔴 反证组：把 golden 夹具按每条变异形状改一遍，`diff` 必须**非空**，
 *      即先证明比对器有鉴别力，再采信它的"全等"。
 *
 * 判据全在运行时行为上：真 import 编译产物、真调默认导出、真收 `registerTool`。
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
} from "../support/tool-surface-snapshot";

/** 注册序（数组下标即契约）：issue→comment→act→context→projects→issues→comments→assignees→links→pulls→builds→search→ready→iterations */
const IDX = {
	label: 0,
	description: 1,
	pulls: 9,
	builds: 10,
	search: 11,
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

describe("guard: 工具注册面 golden 全等（pi-onedev#45）", () => {
	it("注册面与 golden 逐字段全等（含注册顺序，禁止 sort）", () => {
		expect(diffToolSurfaceSnapshot(actual, golden)).toEqual([]);
	});

	it("实际快照与 golden 各自合法：非空 + parameters 非空壳（防空集恒真 / 防 JSON 归一掏空）", () => {
		expect(snapshotProblems(actual)).toEqual([]);
		expect(snapshotProblems(golden)).toEqual([]);
		expect(actual.tools).toHaveLength(14);
		expect(golden.tools).toHaveLength(14);
	});

	it("golden 的 name 序列 == tool-surface.ts 真相源（单改 golden 蒙混不过）", () => {
		expect(golden.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(actual.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
	});

	it("🔴 反证 · M2 篡改 label 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.label].label = "OneDev Context XL";
			}),
			`tools[${IDX.label}].label`
		);
	});

	it("🔴 反证 · M4 篡改 description 文案必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.description].description = "totally different description";
			}),
			`tools[${IDX.description}].description`
		);
	});

	it("🔴 反证 · M5 篡改 promptSnippet 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.search].promptSnippet = "totally different snippet";
			}),
			`tools[${IDX.search}].promptSnippet`
		);
	});

	it("🔴 反证 · M6 调换注册顺序（pulls ↔ builds）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.pulls];
				s.tools[IDX.pulls] = s.tools[IDX.builds];
				s.tools[IDX.builds] = a;
			}),
			`tools[${IDX.pulls}].name`
		);
	});

	it("🔴 反证 · M11 execute 加第三个形参必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.label].executeArity = 3;
			}),
			`tools[${IDX.label}].executeArity`
		);
	});

	it("🔴 反证 · M3b 只改 schema 内部 description（键数不变）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const limit = s.tools[IDX.search].parameters.properties as Record<string, unknown>;
				(limit.limit as Record<string, unknown>).description = "MAX HITS RENAMED";
			}),
			`tools[${IDX.search}].parameters.properties.limit.description`
		);
	});

	it("🔴 反证 · M3c 注入一个全新可选参数必须判红", () => {
		expectCaught(
			mutated((s) => {
				const props = s.tools[IDX.label].parameters.properties as Record<string, unknown>;
				props.injectedBypass = { type: "boolean", description: "injected" };
			}),
			`tools[${IDX.label}].parameters.properties.injectedBypass`
		);
	});

	it("🔴 反证 · 空快照（工具全被摘掉）必须判红而不是 [] === [] 恒绿", () => {
		expect(snapshotProblems({ tools: [] }).length).toBeGreaterThan(0);
		expect(diffToolSurfaceSnapshot({ tools: [] }, golden).length).toBeGreaterThan(0);
	});
});
