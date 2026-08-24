/**
 * 冒烟：扩展可加载、onedev_* 工具面完整注册（label + execute 齐备）。
 * 运行于构建后的 dist/（gate 阶梯保证 build 先行）。
 */
import { describe, expect, it } from "vitest";

import * as mod from "../dist/index.js";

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

const EXPECTED_TOOLS = [
	"onedev_context",
	"onedev_projects",
	"onedev_issues",
	"onedev_comments",
	"onedev_assignees",
	"onedev_links",
	"onedev_pulls",
	"onedev_builds",
	"onedev_search",
	"onedev_ready",
	"onedev_iterations",
];

describe("pi-onedev bootstrap", () => {
	it("default-exports a register function", () => {
		expect(typeof mod.default).toBe("function");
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
		const names = defs.map((d) => d.name);
		// full-tool-surface guard: exact set match (catches both missing AND
		// drifted/renamed tools — this test used to miss onedev_iterations).
		expect([...names].sort()).toEqual([...EXPECTED_TOOLS].sort());
		for (const expected of EXPECTED_TOOLS) {
			expect(names, `${expected} 应已注册`).toContain(expected);
		}
		for (const d of defs) {
			expect(typeof d.label, `${d.name}.label`).toBe("string");
			expect(typeof d.execute, `${d.name}.execute`).toBe("function");
		}
	});
});
