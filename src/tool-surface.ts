/**
 * onedev_* 工具注册面的**唯一真相源**（pi-onedev#43）。
 *
 * 为什么单独成文件：`test/smoke.test.ts`（本仓构建产物面）与
 * `scripts/check-version-matrix.sh`（0.99.2 / 1.0.0 两版宿主面）都必须核对
 * "注册面完整且未漂移"。若两处各写一份名单，名单本身就成了第二真相源——
 * 加了 `onedev_iterations` 只改一处，另一处照样绿，这正是 #41 之前漏检的成因。
 *
 * 工具面在 1.0 迁移中**零变化**（11 个工具，无新增/删除/改名）。本文件让"不变"
 * 成为机器可核对的断言，而不是靠人记。
 *
 * ⚠️ 防空集恒真：名单为空时，"精确集合相等"会退化成 `[] === []` 而恒绿。
 * `diffToolSurface()` 会把空名单显式标成 `missing: ["<名单为空>"]` 交调用方判红。
 */
export const EXPECTED_ONEDEV_TOOLS: readonly string[] = [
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

/** 名单为空时的哨兵名——用于把"空集恒真"变成可判红的显式差异。 */
const EMPTY_SENTINEL = "<工具名单为空：防空集恒真>";

/** 工具面差异。`missing` = 该注册却没有；`unexpected` = 注册了但不在名单内。 */
export interface ToolSurfaceDiff {
	missing: string[];
	unexpected: string[];
}

/** 比对实际注册面与名单。两个方向都查——漏注册与偷偷改名都会被抓到。 */
export function diffToolSurface(actual: readonly string[]): ToolSurfaceDiff {
	if (EXPECTED_ONEDEV_TOOLS.length === 0) {
		return { missing: [EMPTY_SENTINEL], unexpected: [] };
	}
	const expected = new Set(EXPECTED_ONEDEV_TOOLS);
	return {
		missing: EXPECTED_ONEDEV_TOOLS.filter((n) => !actual.includes(n)),
		unexpected: [...new Set(actual)].filter((n) => !expected.has(n)).sort(),
	};
}

/** 差异为空即"注册面与名单精确一致"。 */
export function toolSurfaceOk(diff: ToolSurfaceDiff): boolean {
	return diff.missing.length === 0 && diff.unexpected.length === 0;
}
