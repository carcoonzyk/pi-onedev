/**
 * 工具注册：`onedev_build`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = build（1 槽 = `builds` + 日志）：构建列表 / 单条状态 / 日志流。
 * **单动作叶不设 `action` 开关**：子形状由 `buildId` / `buildLogs` 两个**取值**表达，
 * 它们不是两条意图路径 —— 日志是同一构建实体的一个表示（`GET /builds/{id}/log`）。
 *
 * 日志是二进制/流式载荷（`RequestOptions.binary`），失败面含"日志流中断"，与工单 /
 * PR / 附件的信封不同族，故按 `#204` §1 独立成叶。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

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
			"onedev_build(...) — 读取 OneDev 构建：列表（query/limit）、单条状态（buildId）或构建日志（buildId + buildLogs:true → GET /builds/{id}/log）。日志是流式/二进制载荷，中断会以 UPSTREAM / CANCELLED 信封出现；只读面，触发 CI 不在此叶。失败按 code 分支（AUTH / NOT_FOUND / UPSTREAM / CANCELLED）。",
		promptSnippet: "OneDev builds: list/status/logs (read-only)",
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
				const cli = await makeClient(params.account, signal);
				if (params.jobs !== undefined) {
					return json(await buildsOps.listBuildJobs(cli, params.jobs));
				}
				if (params.buildId !== undefined) {
					if (params.buildLogs) {
						return json(await buildsOps.getBuildLogs(cli, params.buildId));
					}
					return json(await buildsOps.getBuild(cli, params.buildId));
				}
				return json(await buildsOps.listBuilds(cli, { query: params.query, limit: params.limit }));
			});
		},
	});
}
