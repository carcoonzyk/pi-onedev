/**
 * 迁移 dry-run 的唯一入口（pi-onedev#196 / 194a）。
 *
 * 模块分工（按职责拆分，每文件 ≤300 行）：
 *   - plan-read.ts    只读快照（issue 详情/字段/评论/链接/附件闭环）
 *   - plan-specs.ts   目标项目规格读取 + fields/states/links 三节
 *   - plan-shared.ts  引用聚合 / 评论 / 附件分节 / 幂等只读预检
 *   - plan-issue.ts   issue scope 编排
 *   - plan-comment.ts comment scope 编排
 *
 * 🔴 零写入：全部读取；结构守卫扫描 `src/migrate/**` 的 post/put/del/request。
 */
import type { OneDevClient } from "../client.js";
import { commentDryRun } from "./plan-comment.js";
import { issueDryRun } from "./plan-issue.js";
import type { MigrateReport, MigrateRequest } from "./plan-types.js";

export async function migrateDryRun(
	cli: OneDevClient,
	request: MigrateRequest
): Promise<MigrateReport> {
	return request.scope === "issue" ? issueDryRun(cli, request) : commentDryRun(cli, request);
}

export type { MigrateRequest, MigrateReport } from "./plan-types.js";
