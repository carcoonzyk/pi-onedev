/**
 * 正文**锚点外科编辑**（`descriptionEdits`，pi-onedev#42）—— issue 侧的**薄适配器**。
 *
 * 唯一实现已抽到 `src/anchor-edits.ts`（pi-onedev#193 / 决议 #188 comment 12280）：issue 正文
 * 与评论 `edits` 是同一件事的两个载体，**共用一份**判据（exact-first + 仅行尾空白宽容 +
 * 重叠计数唯一性 + 重叠区间拒绝 + 候选行）。本文件只保留历史导出面：
 *
 *   - `dist/issues/description-edits.js` 路径不变（`test/guards/description-edits.guard.test.ts`
 *     与引擎判据用例直接 import 它）；
 *   - 字段名 `description` / `descriptionDeltas` 不变（wire 面零变化）；
 *   - `matchOffsets` / `anchorCandidates` 再导出（引擎算法面的断言入口）。
 *
 * ---------------------------------------------------------------------------
 * 相对 #42 的**有意变更**（两处收紧 + 一处匹配宽容；均不放宽任何冻结不变量）
 * ---------------------------------------------------------------------------
 * 1. 匹配从 `exact-only` 变成 `exact-first + 仅每行行尾空白宽容`（等价 pi 的 `trimEnd`，
 *    不做 NFKC / 引号 / 破折号 / 空格映射）；
 * 2. 新增「全部应用后正文与原文字节相同」⇒ `VALIDATION`（净无变化批是「以为改了」的写入，
 *    服务端会 200 但 revisionCount 不动；守卫轴 7）。
 * 三条冻结不变量原样保留：**重叠拒绝**、**0 命中的候选行 + 1-based 行号**、
 * **写入通道 `application/json`**（后者在 `src/issues/update.ts` 的唯一写入通道里，守卫轴 7 钉住）。
 */

import {
	type AnchorEdit,
	type AnchorEditDelta,
	type AnchorEditPlan,
	type AnchorEditSite,
	assertAnchorEditsShape,
	planAnchorEdits,
} from "../anchor-edits.js";

export {
	type AnchorCandidate,
	anchorCandidates,
	matchOffsets,
} from "../anchor-edits.js";

/** 一条锚点编辑：`oldText` 必须在原始正文里恰好出现一次，替换为 `newText`。 */
export type DescriptionEdit = AnchorEdit;
/** 单条 edit 的 diff 摘要（`oldLength` 是原文里**被替换的字节数**）。 */
export type EditDelta = AnchorEditDelta;

/** splice 结果：整篇新正文 + 逐条 diff 摘要（字段名沿用 #42 的 `description`）。 */
export interface DescriptionEditPlan {
	description: string;
	deltas: AnchorEditDelta[];
}

/** issue 侧的现场标签（没有工单号时退化为 `issue`；错误文案仍点名 `descriptionEdits`）。 */
function issueSite(at?: string): AnchorEditSite {
	return {
		label: at ?? "issue",
		param: "descriptionEdits",
		rewrite: "description",
		inspectHint: "只想确认片段存在请用 onedev_issue action=get",
	};
}

/**
 * 形状校验（**不需要原文**，故可在任何 REST 调用之前跑）：fail-fast，零 HTTP。
 * 空数组 / 非字符串 / 空锚点 / `oldText === newText` 全部拒绝。
 */
export function assertDescriptionEditsShape(edits: unknown): asserts edits is DescriptionEdit[] {
	assertAnchorEditsShape(edits, issueSite());
}

/**
 * 全或无 splice：所有 edits 对**同一份原始正文**定位 → 唯一性断言 → 重叠断言 → 从后往前拼。
 *
 * 任何一条断言失败都抛 VALIDATION（调用方尚未发出 POST ⇒ 正文逐字未变）。
 */
export function planDescriptionEdits(
	original: string,
	edits: unknown,
	at?: string
): DescriptionEditPlan {
	const plan: AnchorEditPlan = planAnchorEdits(original, edits, issueSite(at));
	return { description: plan.content, deltas: plan.deltas };
}
