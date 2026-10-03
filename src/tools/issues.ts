/**
 * 工具注册：`onedev_issues`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * list / get / create / update / close / reopen（#2 batch）。
 *
 * 这是 11 个工具里最大的一块——execute 按 action 分派六条业务路径，故注释与
 * 分支顺序逐字沿用拆前实现（文案与行为面零改动是本票的硬约束）。
 * ops 实现按生命周期阶段分布在 ../issues/*.ts；此处直接从精确子模块取，
 * 让依赖 DAG 在 import 行上一眼可见，而不是透过门面猜。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { briefIssue } from "../format.js";
import { briefGlobalIssues } from "../issues/brief.js";
import { createIssue, createIssuesBatch } from "../issues/create.js";
import { listIssuesDetailed } from "../issues/query.js";
import { getIssue, issueOpBrief } from "../issues/read.js";
import { closeIssue, reopenIssue, stateCandidateNames } from "../issues/transition.js";
import { updateIssue, updateIssuesBatch } from "../issues/update.js";
import * as projectsOps from "../projects.js";
import { StringEnum, accountParam, verboseParam } from "../tool-params.js";
import { makeClient, run, stateConfig } from "../tool-runtime.js";

export function registerIssuesTool(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_issues: list / get / create / update / close / reopen  (#2 batch)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_issues",
		label: "OneDev Issues",
		description:
			'onedev_issues(action[, ...]) — OneDev issue 全操作：list（project/state/query 过滤）/ get（ref）/ create（单条或批量 issues:[]）/ update（单条或批量）/ close（批量 refs:[]）/ reopen。触发：issue 增删改查、批量关闭、状态流转。关键契约：引用一律 "path#N"；close 批量返 {total,succeeded,failed,results}，部分失败不中断；close/reopen 幂等（已是目标态返 noop 计 succeeded）；update 可 descriptionMode append；get 带 custom fields。失败：结构化信封 {status,code,message,hint?} 按 code 分支，406 时 hint 附候选状态名。',
		promptSnippet: "OneDev issues: list / get / create / update / close / reopen (batch-aware)",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "create", "update", "close", "reopen"], {
				description: "Issues action",
			}),
			account: accountParam(),
			project: Type.Optional(
				Type.String({
					description:
						"list/create scope: project path (batch create: default project for items without project)",
				})
			),
			state: Type.Optional(
				Type.String({ description: 'list: state filter ("Open"/"Closed"/custom)' })
			),
			query: Type.Optional(
				Type.String({
					description: 'list: extra OneDev query criteria, e.g. `"Title" contains "fix"`',
				})
			),
			ref: Type.Optional(
				Type.String({ description: 'issue reference: "projectPath#12", "#12" or "12"' })
			),
			title: Type.Optional(Type.String({ description: "create/update: issue title (single)" })),
			description: Type.Optional(
				Type.String({ description: "create/update: issue description (single)" })
			),
			descriptionMode: Type.Optional(
				StringEnum(["replace", "append"], {
					description:
						'update: "replace" (default) writes description verbatim; "append" concatenates after the CURRENT description (GET-modify-write, NOT atomic)',
				})
			),
			refs: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'close: issue refs to close in batch, e.g. ["proj#12", "proj#13"] (breaking: close no longer takes singular ref); each ref "projectPath#12" form',
				})
			),
			closeMap: Type.Optional(
				Type.Boolean({
					description:
						"close: allow closing wayfinder:map issues without triggering Map Guard auto-reopen (default: false)",
				})
			),
			comment: Type.Optional(Type.String({ description: "close/reopen: transition comment" })),
			limit: Type.Optional(
				Type.Number({
					description:
						"list: max issues (default: 50; transparently paginates across pages when >100)",
					default: 50,
				})
			),
			offset: Type.Optional(
				Type.Number({
					description:
						"list: 0-based offset for single-page windowing (when provided, bypasses continuation loop; count is clamped to <=100)",
				})
			),
			verbose: verboseParam(),
			issues: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ description: "issue title" }),
						description: Type.Optional(Type.String()),
						project: Type.Optional(Type.String({ description: "per-item project override" })),
					}),
					{
						description:
							"batch create: issues:[{title,description?,project?}] (batch-aware, single title still works)",
					}
				)
			),
			updates: Type.Optional(
				Type.Array(
					Type.Object({
						ref: Type.String({ description: 'issue ref e.g. "proj#12"' }),
						title: Type.Optional(Type.String()),
						description: Type.Optional(Type.String()),
					}),
					{ description: "batch update: updates:[{ref,title?,description?}] (batch-aware)" }
				)
			),
		}),
		async execute(_id, params) {
			return run(async () => {
				switch (params.action) {
					case "list": {
						const cli = await makeClient(params.account);
						// #18/#39: limit decoupled from single-batch ceiling (100).
						// paged path loops batches; offset = single-page window.
						const { issues, hint } = await listIssuesDetailed(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit,
							offset: params.offset,
						});
						// R2 #15: global (no-project) list completes "#N" urlHints to
						// "path#N" via ONE projects.list keyed by projectId; degradation
						// (mapping failure) is surfaced as an extra hint, never thrown.
						const { briefs, hint: urlHintHint } = await briefGlobalIssues(
							cli,
							issues,
							params.project ?? null
						);
						const hints = [hint, urlHintHint].filter((h): h is string => Boolean(h));
						return JSON.stringify(
							{
								total: briefs.length,
								issues: briefs,
								...(hints.length > 0 ? { hint: hints.join("；") } : {}),
							},
							null,
							2
						);
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref";
						const cli = await makeClient(params.account);
						const full = await getIssue(cli, params.ref, params.project);
						if (!params.verbose) {
							const brief = briefIssue(full, { project: params.project });
							// #5 unified brief: canonical ref/urlHint/webUrl/oneLiner on top of the list-style brief.
							const op = await issueOpBrief(cli, full, {
								projectPath: params.project,
							});
							return JSON.stringify(
								{
									...brief,
									ref: op.ref,
									urlHint: op.urlHint,
									webUrl: op.webUrl,
									oneLiner: op.oneLiner,
									// R2 #13: custom fields ride along on the DEFAULT get brief
									// too (data is already fetched by getIssue); verbose keeps
									// the full wire shape unchanged.
									fields: full.fields,
									...(full.resolvedBy ? { resolvedBy: full.resolvedBy } : {}),
								},
								null,
								2
							);
						}
						return JSON.stringify(full, null, 2);
					}
					case "create": {
						const cli = await makeClient(params.account);
						// batch path: issues:[{title,...}]
						if (params.issues && params.issues.length > 0) {
							const batch = await createIssuesBatch(cli, params.project, params.issues, (ref) =>
								projectsOps.resolveProject(cli, ref)
							);
							return JSON.stringify(
								{
									batch: true,
									...batch,
									hint:
										batch.failed > 0
											? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed} 请检查 results[].error`
											: `批量创建成功 ${batch.succeeded}/${batch.total}`,
								},
								null,
								2
							);
						}
						if (!params.project || !params.title)
							return "error: action=create requires project + title (或批量 issues:[{title}])";
						const proj = await projectsOps.resolveProject(cli, params.project);
						const created = await createIssue(cli, {
							projectId: proj.id,
							title: params.title,
							description: params.description,
						});
						// #5 unified brief passthrough: legacy {id, hygiene} kept, ref/number/
						// state/title/urlHint/webUrl/oneLiner added (undefined keys dropped by JSON).
						return JSON.stringify(
							{
								...created,
								project: proj.path,
								title: created.title ?? params.title,
							},
							null,
							2
						);
					}
					case "update": {
						const cli = await makeClient(params.account);
						if (params.updates && params.updates.length > 0) {
							const batch = await updateIssuesBatch(cli, params.updates, params.project, {
								descriptionMode: params.descriptionMode,
							});
							return JSON.stringify(
								{
									batch: true,
									...batch,
									hint:
										batch.failed > 0
											? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed}`
											: `批量更新成功 ${batch.succeeded}/${batch.total}`,
								},
								null,
								2
							);
						}
						if (!params.ref) return "error: action=update requires ref (或批量 updates:[{ref}])";
						if (!params.title && !params.description)
							return "error: action=update requires title and/or description";
						// #5 unified brief: single update returns the standard op brief (+updated/hygiene).
						const r = await updateIssue(
							cli,
							params.ref,
							{
								title: params.title,
								description: params.description,
								descriptionMode: params.descriptionMode,
							},
							params.project
						);
						return JSON.stringify(r, null, 2);
					}
					case "close":
					case "reopen": {
						const cfg = stateConfig();
						const cli = await makeClient(params.account);
						const candidates = stateCandidateNames([...cfg.closedStates, cfg.reopenState]);
						if (params.action === "close") {
							// vNext D.2: batch-breaking signature — refs:string[], aggregate result.
							if (!params.refs || params.refs.length === 0)
								return 'error: action=close requires refs:string[]（批量破坏式），如 refs:["proj#12","proj#13"]；单个引用也请包成数组';
							const r = await closeIssue(cli, params.refs, {
								comment: params.comment,
								defaultProject: params.project,
								closedStates: cfg.closedStates,
								stateCandidates: candidates,
								closeMap: params.closeMap,
								reopenState: cfg.reopenState,
							});
							return JSON.stringify(r, null, 2);
						}
						if (!params.ref) return "error: action=reopen requires ref";
						const r = await reopenIssue(cli, params.ref, params.comment, params.project, {
							reopenState: cfg.reopenState,
							stateCandidates: candidates,
						});
						return JSON.stringify(r, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
