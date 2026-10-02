/**
 * 冒烟：扩展可加载、onedev_* 工具面完整注册（label + execute 齐备）。
 * 运行于构建后的 dist/（gate 阶梯保证 build 先行）。
 *
 * 工具名单从 `dist/tool-surface.js` 取（pi-onedev#43）：本仓的
 * `scripts/check-version-matrix.sh` 在 0.99.2 / 1.0.0 两版沙箱里核对的是**同一份**
 * 名单。两处各写一份的话，名单本身就是第二真相源——加了工具只改一处，另一处
 * 照样绿（#41 之前漏检 `onedev_iterations` 就是这个成因）。
 */
import { describe, expect, it } from "vitest";

import * as mod from "../dist/index.js";
import { EXPECTED_ONEDEV_TOOLS, diffToolSurface, toolSurfaceOk } from "../dist/tool-surface.js";

interface ToolDef {
	name: string;
	label?: string;
	execute?: (...args: unknown[]) => unknown;
}

interface FakeApi {
	on(): void;
	registerTool(def: ToolDef): void;
	registerCommand(): void;
	notify(): Promise<void>;
}

describe("pi-onedev bootstrap", () => {
	it("default-exports a register function", () => {
		expect(typeof mod.default).toBe("function");
	});

	it("工具名单非空（防空集恒真：空名单会让下面的比对退化成 [] === []）", () => {
		expect(EXPECTED_ONEDEV_TOOLS.length).toBeGreaterThan(0);
		expect(new Set(EXPECTED_ONEDEV_TOOLS).size).toBe(EXPECTED_ONEDEV_TOOLS.length);
	});

	it("registers the full onedev_* tool surface with labels and execute", () => {
		const defs: ToolDef[] = [];
		const fakeApi: FakeApi = {
			on() {},
			registerTool(def) {
				defs.push(def);
			},
			registerCommand() {},
			async notify() {},
		};
		mod.default(fakeApi);
		expect(defs.length).toBeGreaterThan(0);
		const names = defs.map((d) => d.name);
		// full-tool-surface guard: exact set match (catches both missing AND
		// drifted/renamed tools — this test used to miss onedev_iterations).
		expect([...names].sort()).toEqual([...EXPECTED_ONEDEV_TOOLS].sort());
		// 双向差异断言：漏注册 → missing；偷偷多注册/改名 → unexpected。
		const diff = diffToolSurface(names);
		expect(diff.missing).toEqual([]);
		expect(diff.unexpected).toEqual([]);
		expect(toolSurfaceOk(diff)).toBe(true);
		for (const d of defs) {
			expect(typeof d.label, `${d.name}.label`).toBe("string");
			expect(typeof d.execute, `${d.name}.execute`).toBe("function");
		}
	});
});
