/**
 * onedev_issues ops 的**门面（facade）**——历史导入路径 `dist/issues.js` 由本文件独占。
 *
 * pi-onedev#45：原 877 行的 `src/issues.ts` 按 issue 生命周期阶段拆进 `src/issues/`：
 *   - `query.ts`      读·列表：查询构造 / 分页钳制（`ONEDEV_MAX_PAGE_SIZE`、`clampPageLimit`、`listIssuesDetailed`）
 *   - `brief.ts`      读·整形：`briefGlobalIssues`（全局 urlHint 补全 + 降级 hint）
 *   - `ref.ts`        引用解析：双空间（number / global internal id）`resolveIssue`
 *   - `read.ts`       读·单条：`getIssue` / `getIssueFields` / `issueOpBrief`
 *   - `create.ts`     建档：`createIssue` / `createIssuesBatch`
 *   - `update.ts`     改档：`updateIssue` / `updateIssuesBatch` / `updateIssueTitle` / `updateIssueDescription`
 *   - `transition.ts` 状态流转：`transitionIssue` / `closeIssue` / `reopenIssue` / 候选状态名
 *
 * ⚠️ 本文件用**逐名显式**再导出（而非 `export *`）：拆分前的导出键集合必须**逐字不变**
 * ——`dist/issues.js` 是 14 个测试与 2 个脚本的导入路径，而 `ref.ts` 的 `pathOfProjectId`
 * 是子模块内部协作符号，本就不在历史面上。显式列名让"导出面漂移"在 review 里自明，
 * 也让 `Object.keys` 前后对拍成为可机跑的门禁证据：冻结清单已固化为
 * `test/guards/issues-export-surface.guard.test.ts`（23 键全等 + 防空集恒真 + 反证组），
 * 多导出一个键（如误加 `pathOfProjectId`）即判红——**改本文件的再导出行前先看那条守卫**。
 *
 * 子模块之间是单向 DAG（query ← ref ← read ← {create, update, transition}，brief 独立），
 * 无环；`dpdm --circular` 保持绿。
 */

// —— 值导出（与拆分前逐字一致）——
export {
	ONEDEV_MAX_PAGE_SIZE,
	clampPageLimit,
	issueScopeQuery,
	listIssues,
	listIssuesDetailed,
} from "./issues/query.js";
export { briefGlobalIssues } from "./issues/brief.js";
export { resolveIssue } from "./issues/ref.js";
export { getIssue, getIssueFields, issueOpBrief } from "./issues/read.js";
export { createIssue, createIssuesBatch } from "./issues/create.js";
export {
	updateIssue,
	updateIssueDescription,
	updateIssueTitle,
	updateIssuesBatch,
} from "./issues/update.js";
export {
	STOCK_ISSUE_STATES,
	closeIssue,
	customStateHintText,
	isBatchTransitionFailure,
	reopenIssue,
	stateCandidateNames,
	transitionIssue,
} from "./issues/transition.js";

// —— 类型导出（与拆分前逐字一致）——
export type { ListIssuesOpts, ListIssuesResult } from "./issues/query.js";
export type { GlobalBriefResult } from "./issues/brief.js";
export type { ResolvedIssue } from "./issues/ref.js";
export type { IssueWithFields } from "./issues/read.js";
export type { BatchIssueInput, BatchIssueResult, CreateIssueResult } from "./issues/create.js";
export type {
	BatchUpdateInput,
	BatchUpdateResult,
	UpdateIssueInput,
} from "./issues/update.js";
export type {
	BatchTransitionFailure,
	CloseBatchResult,
	CloseBatchResultItem,
	CloseOptions,
	ReopenOptions,
	TransitionResult,
} from "./issues/transition.js";
