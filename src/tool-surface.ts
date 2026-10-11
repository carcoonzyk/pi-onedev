/**
 * onedev_* 工具注册面的**唯一真相源**（pi-onedev#43 / #52 升级）。
 *
 * 包含：
 *   - Tier-1 核心中枢：onedev_issue (子母工单与全景树), onedev_comment (记忆留痕)
 *   - Tier-2 平台聚合：onedev_act (统一次要运维操作)
 *   - Tier-3 原子兼容层与 Codemode 逃生门：
 *     onedev_context, onedev_projects, onedev_issues, onedev_comments,
 *     onedev_assignees, onedev_links, onedev_pulls, onedev_builds,
 *     onedev_search, onedev_ready, onedev_iterations
 */
export const EXPECTED_ONEDEV_TOOLS: readonly string[] = [
	"onedev_issue",
	"onedev_comment",
	"onedev_act",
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
