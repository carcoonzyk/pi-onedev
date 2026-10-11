/**
 * onedev_* 工具注册面的**唯一真相源**（pi-onedev#54 现代化收敛定稿）。
 *
 * 现代化 4 工具体系：
 *   - onedev_issue   : 工单生命周期与子母工单一体化中枢
 *   - onedev_comment : 施工留痕与工程事实锚点
 *   - onedev_ready   : Wayfinder 就绪前沿探针
 *   - onedev_act     : 统一平台运维操作聚合
 */
export const EXPECTED_ONEDEV_TOOLS: readonly string[] = [
	"onedev_issue",
	"onedev_comment",
	"onedev_ready",
	"onedev_act",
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
