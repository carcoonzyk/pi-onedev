/**
 * onedev_* 工具注册面的**唯一真相源**（pi-onedev#54 现代化收敛定稿；pi-onedev#214 起 8 叶 + #248 移植的第 9 叶 migrate + #267 第 10 叶 settings）。
 *
 * 10 叶（`#204` resolution 13558 §3 的 24 槽 × 8 叶终态 + #248 的 migrate 叶 + #267 的 settings 叶，共 26 槽）：
 *   - onedev_issue    : 工单生命周期与子母工单一体化中枢（10 槽，含 claim/link/search）
 *   - onedev_comment  : 施工留痕与工程事实锚点（4 槽）
 *   - onedev_frontier : Wayfinder 就绪前沿探针（1 槽；`#204` §4：原名 onedev_ready 硬切）
 *   - onedev_pull     : PR（拉取请求）读取面（1 槽）
 *   - onedev_build    : 构建状态与日志面（1 槽）
 *   - onedev_plan     : 迭代 / 项目 / 工时 / 审计（4 槽）
 *   - onedev_meta     : 环境自检 / 契约自省（2 槽）
 *   - onedev_attach   : 工单附件（上传 / 清单 / 下载落盘；1 槽）
 *   - onedev_migrate  : 工单/评论迁移（dry-run 计划 + confirm 闸门 apply；1 槽）
 *   - onedev_settings : 分支保护读-改-写（dry-run 默认 + confirm + 环境门控 + 快照/回读；1 槽）
 *
 * 🔴 **名单不在这里手写第二遍**：叶 → 工具名的判决在 `./tool-surface-map.ts`
 * （`LEAF_TOOL_NAMES`，`satisfies Record<ToolSurfaceLeaf, string>` 钉死键集）。
 * 本文件只按叶的顺序把它摊平成名单 —— 于是「`EXPECTED_ONEDEV_TOOLS` 与
 * `tool-surface-map.ts` 一致」是**结构上成立**的（同一个常量），而不是靠人眼对照
 * （`#209` resolution 13561 已否决"手写常量做第二份枚举"）。顺序即注册序契约：
 * `src/index.ts` 依次注册，golden 的数组下标即注册序。
 */
import { LEAF_TOOL_NAMES, TOOL_SURFACE_LEAVES } from "./tool-surface-map.js";

export const EXPECTED_ONEDEV_TOOLS: readonly string[] = TOOL_SURFACE_LEAVES.map(
	(leaf) => LEAF_TOOL_NAMES[leaf]
);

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
