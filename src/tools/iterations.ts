/**
 * 工具注册：`onedev_iterations`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * 只读 list / get（v2 candidate，infra#12）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as iterationsOps from "../iterations.js";
import { StringEnum, accountParam, verboseParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerIterationsTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_iterations: read-only list/get (v2 candidate, infra#12)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_iterations",
		label: "OneDev Iterations",
		description:
			"onedev_iterations(action[, ...]) — OneDev 迭代/看板（只读，v2 candidate）：list（project 作用域，可选 name/closed/startBefore/startAfter/dueBefore/dueAfter 过滤）/ get（iterationId）。触发：wayfinder 发现迭代、按迭代查进度。关键契约：startDay/dueDay 是 epoch **天**（非毫秒）；REST GET /projects/{projectId}/iterations。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev iterations: list / get (read-only)",
		parameters: Type.Object({
			action: StringEnum(["list", "get"], { description: "Iterations action" }),
			project: Type.Optional(
				Type.String({ description: "list: project path scope (flat projectPath)" })
			),
			iterationId: Type.Optional(Type.Number({ description: "get: global iteration id" })),
			verbose: verboseParam(),
			name: Type.Optional(
				Type.String({
					description: "list: case-insensitive name filter; server expands * or % to a wildcard",
				})
			),
			closed: Type.Optional(Type.Boolean({ description: "list: filter by closed state" })),
			startBefore: Type.Optional(
				Type.String({ description: "list: ISO-8601 date; iteration starts on/before" })
			),
			startAfter: Type.Optional(
				Type.String({ description: "list: ISO-8601 date; iteration starts on/after" })
			),
			dueBefore: Type.Optional(
				Type.String({ description: "list: ISO-8601 date; iteration is due on/before" })
			),
			dueAfter: Type.Optional(
				Type.String({ description: "list: ISO-8601 date; iteration is due on/after" })
			),
			limit: Type.Optional(
				Type.Number({ description: "list: max iterations returned", default: 100 })
			),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				switch (params.action) {
					case "list": {
						if (!params.project) return "error: action=list requires project";
						const cli = await makeClient(params.account);
						const wires = await iterationsOps.listIterations(cli, {
							project: params.project,
							name: params.name,
							closed: params.closed,
							startBefore: params.startBefore,
							startAfter: params.startAfter,
							dueBefore: params.dueBefore,
							dueAfter: params.dueAfter,
							limit: params.limit,
						});
						if (params.verbose) return JSON.stringify(wires, null, 2);
						return JSON.stringify(
							wires.map((w) => iterationsOps.briefIteration(w)),
							null,
							2
						);
					}
					case "get": {
						if (params.iterationId === undefined) return "error: action=get requires iterationId";
						const cli = await makeClient(params.account);
						const full = await iterationsOps.getIteration(cli, params.iterationId);
						if (!params.verbose) return JSON.stringify(iterationsOps.briefIteration(full), null, 2);
						return JSON.stringify(full, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
