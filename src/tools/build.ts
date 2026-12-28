/**
 * 工具注册：`onedev_build`（pi-onedev#214 —— `onedev_act` 五面拆出之一；#264 增 trigger 子形状）。
 *
 * 叶 = build（1 槽 = `builds` / 日志 / job 名发现 / 触发）：构建列表 / 单条状态 / 日志流 /
 * 列 job 名（`jobs:{project, ref?}`）/ 触发构建（`trigger:{…}`）。
 * **单动作叶不设 `action` 开关**：子形状由取值表达 ——
 *   - `{buildId}` ⇒ 单条状态；`{buildId, buildLogs:true}` ⇒ 日志流；
 *   - `{jobs:{project, ref?}}` ⇒ 读 buildspec 列 job 名；
 *   - `{trigger:{…}}` ⇒ `POST /job-runs` 两形态触发（pi-onedev#264 = #253 决议）；
 *   - 空调用（或仅 `query`/`limit`）⇒ 列表。
 * 各子形状同传 ⇒ 零 HTTP `VALIDATION`。
 *
 * 日志是二进制/流式载荷（`RequestOptions.binary`），失败面含"日志流中断"，与工单 /
 * PR / 附件的信封不同族，故按 `#204` §1 独立成叶。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as buildsTriggerOps from "../builds-trigger.js";
import * as buildsOps from "../builds.js";
import { OneDevError } from "../runtime/error.js";
import { assertParamFace } from "../runtime/param-face.js";
import { accountParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerBuildTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_build",
		label: "OneDev Build",
		description:
				"onedev_build(...) — 构建面（单动作叶，取值子形状）：列表（query/limit）、单条状态（buildId）、构建日志（buildId + buildLogs:true → GET /streaming/build-logs/{id}，二进制流式载荷）、列 job 名（jobs:{project, ref?} → 读 buildspec 扫 jobs[].name）、触发构建（trigger:{…} → POST /job-runs 两形态：带 pullRequestId 走 JobRunOnPullRequest；否则 JobRunOnCommit 以 project 路径换 projectId、ref 规范化 refs/heads/…、commit 可选缺省查 branch/tag head、reason 默认 agent trigger、params 只收 Record<string,string[]>，返回 {buildId}）、等待（buildId+wait:true(+waitTimeoutSec 默认 300 / 上限 1800) 阻塞到终态 status 帧，回 {status,timedOut,waitedSec}）、取消（buildId+cancel:true 先 GET /builds/{id}：已结束回 {canceled:false,status}，未结束 DELETE /job-runs/{id} 回 {canceled:true}）、重建（buildId+rebuild:true(+reason 默认 agent rebuild) → POST /job-runs/rebuild，回 {buildId}）。jobs/trigger/wait/cancel/rebuild 与 buildId/buildLogs/query/limit 同传互斥，越界超时、缺 buildId 均零 HTTP VALIDATION；空调用仍=列表。失败按 code 分支（AUTH / NOT_FOUND / VALIDATION / UPSTREAM / CANCELLED）。",
			promptSnippet: "OneDev builds: list/status/logs/jobs/trigger/wait/cancel/rebuild",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			buildId: Type.Optional(Type.Number({ description: "builds get/logs: 构建 ID" })),
			buildLogs: Type.Optional(
				Type.Boolean({ description: "builds: 是否抓取构建日志流 (默认 false)" })
			),
			jobs: Type.Optional(
				Type.Object(
					{
						project: Type.String({ description: "jobs: 项目路径（如 demo/proj）" }),
						ref: Type.Optional(Type.String({ description: "jobs: 分支/标签；省略用项目默认分支" })),
					},
					{ description: "jobs: 列出项目 buildspec 里的 job 名（只读）" }
				)
			),
			trigger: Type.Optional(
				Type.Object(
					{
						project: Type.Optional(
							Type.String({
								description: "OnCommit: 项目 flat projectPath（消息体换 projectId）；OnCommit 必填",
							})
						),
						ref: Type.Optional(
							Type.String({
								description:
									"OnCommit: Git ref（必填；main 会规范化为 refs/heads/main，tag 传 refs/tags/<name>）",
							})
						),
						job: Type.Optional(Type.String({ description: "触发: job 名（必填）" })),
						pullRequestId: Type.Optional(
							Type.Number({
								description: "PR 形态: 传此键即走 JobRunOnPullRequest（PR merge preview 构建）",
							})
						),
						commit: Type.Optional(
							Type.String({
								description: "OnCommit: 提交哈希（可选；缺省按 branch/tag head 反查）",
							})
						),
						reason: Type.Optional(
							Type.String({
								description: '触发原因（可选；默认 "agent trigger"，服务端 @NotEmpty）',
							})
						),
						params: Type.Optional(
							Type.Record(Type.String(), Type.Array(Type.String()), {
								description:
									'触发参数表：Record<string,string[]>（如 {"env":["prod"]}；裸字符串非法 ⇒ 零 HTTP VALIDATION）',
							})
						),
					},
					{
						description:
							"触发构建（POST /job-runs）：带 pullRequestId ⇒ JobRunOnPullRequest；否则 JobRunOnCommit（project+ref+job 必填）",
					}
				)
				),
			wait: Type.Optional(
				Type.Boolean({ description: "builds: 阻塞等待到构建终态 status 帧 (默认 false)" })
			),
			waitTimeoutSec: Type.Optional(
				Type.Number({ description: "builds wait: 等待超时秒数 (默认 300，上限 1800)" })
			),
			cancel: Type.Optional(Type.Boolean({ description: "builds: 取消未结束的构建 (默认 false)" })),
			rebuild: Type.Optional(Type.Boolean({ description: "builds: 原地重跑该构建 (默认 false)" })),
			reason: Type.Optional(
				Type.String({ description: "builds rebuild: 重跑原因 (默认 agent rebuild)" })
			),
			query: Type.Optional(Type.String({ description: "builds: 查询语法过滤字符串" })),
			limit: Type.Optional(Type.Number({ description: "列表查询最大条数 (默认 50)", default: 50 })),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：单动作叶 —— 未知键一律零 HTTP VALIDATION。
				assertParamFace("onedev_build", params);
				if (params.jobs !== undefined) {
					const conflicts = [
						params.buildId !== undefined ? "buildId" : null,
						params.buildLogs !== undefined ? "buildLogs" : null,
						params.trigger !== undefined ? "trigger" : null,
						params.wait !== undefined ? "wait" : null,
						params.waitTimeoutSec !== undefined ? "waitTimeoutSec" : null,
						params.cancel !== undefined ? "cancel" : null,
						params.rebuild !== undefined ? "rebuild" : null,
						params.reason !== undefined ? "reason" : null,
						params.query !== undefined ? "query" : null,
						params.limit !== undefined ? "limit" : null,
					].filter((key): key is string => key !== null);
					if (conflicts.length > 0) {
						throw new OneDevError(
							`参数冲突：jobs 与 ${conflicts.join(" / ")} 不能同传（一次调用只许命中一个形状）`,
							undefined,
							true,
							{
								code: "VALIDATION",
								hint: "jobs 形状只传 jobs:{project, ref?}；去掉其它形状键后重试",
							}
						);
					}
				}
				const triggerInput = params.trigger;
				if (triggerInput !== undefined) {
					const conflictKeys = [
						"buildId",
						"buildLogs",
						"jobs",
						"wait",
						"waitTimeoutSec",
						"cancel",
						"rebuild",
						"reason",
						"query",
						"limit",
					].filter((key) => params[key as keyof typeof params] !== undefined);
					if (conflictKeys.length > 0)
						throw new OneDevError(
							`onedev_build 的 trigger 形状与既有形状参数 ${conflictKeys.map((k) => `"${k}"`).join("、")} 不能同传（未发出任何请求）`,
							undefined,
							true,
							{
								code: "VALIDATION",
								hint: "trigger 单独使用；列表用 query/limit；单条/日志用 buildId(+buildLogs)",
							}
						);
				}
				// 嵌套 trigger 的纯校验/归一排在 makeClient 之前（被拒的调用一个请求都不发）。
				const parsedTrigger =
					triggerInput !== undefined ? buildsTriggerOps.parseTrigger(triggerInput) : undefined;
				// 形状判定/互斥/超时边界必须在 makeClient 之前（被拒调用零 HTTP，pi-onedev#265）。
				const call = buildsOps.resolveBuildCall({
					buildId: params.buildId,
					buildLogs: params.buildLogs,
					wait: params.wait,
					waitTimeoutSec: params.waitTimeoutSec,
					cancel: params.cancel,
					rebuild: params.rebuild,
					reason: params.reason,
				});
				const cli = await makeClient(params.account, signal);
				if (params.jobs !== undefined) {
					return json(await buildsOps.listBuildJobs(cli, params.jobs));
				}
				if (parsedTrigger !== undefined) {
					return json(await buildsTriggerOps.triggerBuild(cli, parsedTrigger));
				}
				switch (call.shape) {
					case "list":
						return json(
							await buildsOps.listBuilds(cli, { query: params.query, limit: params.limit })
						);
					case "get":
						return json(await buildsOps.getBuild(cli, call.buildId));
					case "logs":
						return json(await buildsOps.getBuildLogs(cli, call.buildId));
					case "wait":
						return json(await buildsOps.waitBuild(cli, call.buildId, call.waitTimeoutSec));
					case "cancel":
						return json(await buildsOps.cancelBuild(cli, call.buildId));
					case "rebuild":
						return json(await buildsOps.rebuildBuild(cli, call.buildId, call.reason));
				}
			});
		},
	});
}
