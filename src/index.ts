/**
 * pi-onedev — OneDev integration for the Pi coding agent (v1).
 *
 * Tool surface (SPEC): onedev_context, onedev_projects, onedev_issues,
 * onedev_comments, onedev_assignees (claim), onedev_links, onedev_pulls,
 * onedev_builds, onedev_search, onedev_ready.
 * v2 candidate: onedev_iterations (read-only list/get, infra#12).
 *
 * Auth v1: ~/.config/pi-onedev/config.json (0600) + PI_ONEDEV_TOKEN env
 * override; every tool takes an optional `account` parameter. See config.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as assigneesOps from "./assignees.js";
import * as buildsOps from "./builds.js";
import { OneDevClient } from "./client.js";
import * as commentsOps from "./comments.js";
import { loadConfig, readStateConfig, resolveAccount } from "./config.js";
import * as contextOps from "./context.js";
import { errorEnvelope } from "./errors.js";
import { briefIssue } from "./format.js";
import * as issuesOps from "./issues.js";
import * as iterationsOps from "./iterations.js";
import * as linksOps from "./links.js";
import * as projectsOps from "./projects.js";
import * as pullsOps from "./pulls.js";
import * as readyOps from "./ready.js";
import * as searchOps from "./search.js";
import { resolveCredential } from "./vault.js";

// ---------------------------------------------------------------------------
// Helpers (ported conventions from pi-gitea-rust)
// ---------------------------------------------------------------------------

function StringEnum(values: readonly string[], options?: { description?: string }) {
	return Type.Union(
		values.map((v) => Type.Literal(v)),
		options?.description ? { description: options.description } : undefined
	);
}

/** AgentToolResult-shaped text result (SDK requires `details` present). */
interface TextResult {
	content: [{ type: "text"; text: string }];
	details: unknown;
}

function toolResult(text: string, details?: unknown): TextResult {
	return { content: [{ type: "text", text }], details: details ?? undefined };
}

async function makeClient(account: string | undefined): Promise<OneDevClient> {
	let acc = resolveAccount(account);
	if (acc.vaultKey && !acc.token) {
		const secret = await resolveCredential(acc);
		acc = { ...acc, token: secret };
	}
	return new OneDevClient(acc);
}

/** Run an op and convert any throw into the structured vNext error envelope. */
async function run(fn: () => Promise<string>): Promise<TextResult> {
	try {
		return toolResult(await fn());
	} catch (err) {
		// F (vNext): unified structured exit — {status:"error", code, message, hint?}
		// instead of a bare string, so callers branch on code without parsing prose.
		return toolResult(JSON.stringify(errorEnvelope(err), null, 2));
	}
}

/**
 * F (vNext): read closedStates/reopenState from the active config (defaults
 * applied + validated in readStateConfig). Called AFTER account resolution
 * succeeded, so a readable config is guaranteed.
 */
function stateConfig(): { closedStates: string[]; reopenState: string } {
	const { config } = loadConfig();
	return readStateConfig(config);
}

const accountParam = () =>
	Type.Optional(
		Type.String({
			description:
				"Account name from ~/.config/pi-onedev/config.json. Omit to use defaultAccount (PI_ONEDEV_TOKEN env overrides both).",
		})
	);

/** #11: default-project scope so bare refs ("#12"/"12") resolve instead of failing. */
const projectScopeParam = () =>
	Type.Optional(
		Type.String({
			description:
				'Default project scope (flat projectPath). REQUIRED for bare refs ("#12" or "12") — without it they cannot be located; omit when every ref is the complete "projectPath#number" form.',
		})
	);

const verboseParam = () =>
	Type.Optional(
		Type.Boolean({
			description: "Include full wire fields instead of the trimmed brief view.",
			default: false,
		})
	);

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------
export default function register(api: ExtensionAPI): void {
	// ------------------------------------------------------------------
	// onedev_context: whoami / health / config
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_context",
		label: "OneDev Context",
		description:
			"onedev_context(action[, account]) — OneDev 连接自检。触发：开工前确认 server 可达/账号可用、排查连接问题。config 回显解析后配置（不回显 token）。失败：health 失败返原因；401 → 凭证问题，提示用户检查配置。",
		promptSnippet: "OneDev context: whoami / health / config",
		parameters: Type.Object({
			action: StringEnum(["whoami", "health", "config"], {
				description: "Context action: whoami | health | config",
			}),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				if (params.action === "config") {
					const report = contextOps.configReport(params.account);
					return JSON.stringify(report, null, 2);
				}
				const cli = await makeClient(params.account);
				const r =
					params.action === "whoami" ? await contextOps.whoami(cli) : await contextOps.health(cli);
				return JSON.stringify(r, null, 2);
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_projects: list / get / create  (#1 foolproof cloneUrl)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_projects",
		label: "OneDev Projects",
		description:
			"onedev_projects(action[, ...]) — OneDev 项目。list（分页 brief，含 cloneUrl/sshUrl/webUrl）/ get（数字 id 或扁平路径）/ create（name→返回 cloneUrl）。触发：要 clone 仓库、找项目、新建项目。关键契约：OneDev 用扁平 projectPath（a/b/c），非 Gitea owner/repo；cloneUrl 直接用返回值，勿手拼。失败：404 → 路径不存在。",
		promptSnippet: "OneDev projects: list / get / create (returns cloneUrl)",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "create"], { description: "Projects action" }),
			account: accountParam(),
			ref: Type.Optional(
				Type.String({
					description: "get: numeric project id or flat path (e.g. pi-onedev-smoke or a/b/c)",
				})
			),
			name: Type.Optional(
				Type.String({
					description: "create: project name (= flat path segment, e.g. my-group/my-project)",
				})
			),
			description: Type.Optional(Type.String({ description: "create: project description" })),
			limit: Type.Optional(Type.Number({ description: "list: max projects", default: 100 })),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "list": {
						const r = await projectsOps.listProjects(cli, { limit: params.limit });
						return JSON.stringify(r, null, 2);
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref (id or path)";
						const r = await projectsOps.getProject(cli, params.ref);
						return JSON.stringify(r, null, 2);
					}
					case "create": {
						if (!params.name) return "error: action=create requires name";
						const created = await projectsOps.createProject(cli, {
							name: params.name,
							description: params.description,
						});
						let full: unknown;
						try {
							full = await projectsOps.getProject(cli, String(created.id));
						} catch {
							full = null;
						}
						return JSON.stringify(
							{
								...created,
								project: full,
								hint: `clone: git clone ${created.cloneUrl ?? created.webUrl ?? "<unknown>"}`,
							},
							null,
							2
						);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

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
						const { issues, hint } = await issuesOps.listIssuesDetailed(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit,
							offset: params.offset,
						});
						// R2 #15: global (no-project) list completes "#N" urlHints to
						// "path#N" via ONE projects.list keyed by projectId; degradation
						// (mapping failure) is surfaced as an extra hint, never thrown.
						const { briefs, hint: urlHintHint } = await issuesOps.briefGlobalIssues(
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
						const full = await issuesOps.getIssue(cli, params.ref, params.project);
						if (!params.verbose) {
							const brief = briefIssue(full, { project: params.project });
							// #5 unified brief: canonical ref/urlHint/webUrl/oneLiner on top of the list-style brief.
							const op = await issuesOps.issueOpBrief(cli, full, {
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
							const batch = await issuesOps.createIssuesBatch(
								cli,
								params.project,
								params.issues,
								(ref) => projectsOps.resolveProject(cli, ref)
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
						const created = await issuesOps.createIssue(cli, {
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
							const batch = await issuesOps.updateIssuesBatch(cli, params.updates, params.project, {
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
						const r = await issuesOps.updateIssue(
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
						const candidates = issuesOps.stateCandidateNames([
							...cfg.closedStates,
							cfg.reopenState,
						]);
						if (params.action === "close") {
							// vNext D.2: batch-breaking signature — refs:string[], aggregate result.
							if (!params.refs || params.refs.length === 0)
								return 'error: action=close requires refs:string[]（批量破坏式），如 refs:["proj#12","proj#13"]；单个引用也请包成数组';
							const r = await issuesOps.closeIssue(cli, params.refs, {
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
						const r = await issuesOps.reopenIssue(cli, params.ref, params.comment, params.project, {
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

	// ------------------------------------------------------------------
	// onedev_comments: add / list  (#2 batch)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_comments",
		label: "OneDev Comments",
		description:
			"onedev_comments(action[, ...]) — OneDev issue 评论：add（单条或批量 comments:[]）/ list（ref[, limit]）。触发：补讨论、读 issue 讨论串。关键契约：批量返 {total,succeeded,failed,results}；以登录账号身份发布；裸引用（#12/12）需配 project 参数。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev comments: add / list (batch-aware)",
		parameters: Type.Object({
			action: StringEnum(["add", "list"], { description: "Comments action" }),
			ref: Type.Optional(
				Type.String({ description: 'issue reference: "projectPath#12" (single add/list)' })
			),
			project: projectScopeParam(),
			content: Type.Optional(Type.String({ description: "add: comment body (markdown) single" })),
			limit: Type.Optional(Type.Number({ description: "list: max comments", default: 50 })),
			account: accountParam(),
			comments: Type.Optional(
				Type.Array(
					Type.Object({
						ref: Type.String({ description: "issue ref" }),
						content: Type.String({ description: "comment body" }),
					}),
					{
						description:
							"batch add: comments:[{ref,content}] (batch-aware, single ref+content still works)",
					}
				)
			),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "add") {
					if (params.comments && params.comments.length > 0) {
						const batch = await commentsOps.addCommentsBatch(cli, params.comments, params.project);
						return JSON.stringify(
							{
								batch: true,
								...batch,
								hint:
									batch.failed > 0
										? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed}`
										: `批量评论成功 ${batch.succeeded}/${batch.total}`,
							},
							null,
							2
						);
					}
					if (!params.ref)
						return "error: action=add requires ref (或批量 comments:[{ref,content}])";
					if (!params.content) return "error: action=add requires content";
					const r = await commentsOps.addComment(cli, {
						ref: params.ref,
						content: params.content,
						defaultProject: params.project,
					});
					return JSON.stringify(r, null, 2);
				}
				if (!params.ref) return "error: action=list requires ref";
				const r = await commentsOps.listComments(cli, {
					ref: params.ref,
					limit: params.limit,
					defaultProject: params.project,
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_assignees: set / clear / claim / get — claim has anti-race semantics
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_assignees",
		label: "OneDev Assignees",
		description:
			"onedev_assignees(action, ref[, ...]) — OneDev issue 指派：get（查当前）/ set（替换为 users[]）/ clear（清空）/ claim（认领，可指定 user）。触发：指派/认领 issue、查谁负责。关键契约：claim 防竞争——写前复查未指派 + 写后回读校验，并发争用返持有人（不覆盖、不静默失败）。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev assignees: set / clear / claim (anti-race)",
		parameters: Type.Object({
			action: StringEnum(["get", "set", "clear", "claim"], { description: "Assignees action" }),
			ref: Type.String({ description: 'issue reference: "projectPath#12", "#12" or "12"' }),
			project: projectScopeParam(),
			users: Type.Optional(
				Type.Array(Type.String(), {
					description: "set: usernames to assign (replaces current list)",
					minItems: 1,
				})
			),
			user: Type.Optional(
				Type.String({ description: "claim: username (defaults to the account's own user)" })
			),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "get":
						return JSON.stringify(
							await assigneesOps.getAssignees(cli, params.ref, params.project),
							null,
							2
						);
					case "set": {
						if (!params.users) return "error: action=set requires users[]";
						const r = await assigneesOps.setAssignees(cli, {
							ref: params.ref,
							users: params.users,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "clear": {
						const r = await assigneesOps.clearAssignees(cli, {
							ref: params.ref,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "claim": {
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_links: add / list / remove  (#2 batch + #4 foolproof)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_links",
		label: "OneDev Issue Links",
		description:
			"onedev_links(action[, ...]) — OneDev issue 链接：add（source,target[,specId] 或批量 links:[]）/ list（ref）/ remove（linkId）。触发：建父子/相关关系、查 issue 关系网。关键契约：stock 仅 spec 1=Sub Issues（source=父侧 1:N）、2=Related（对称）；specId>2 = 实例定制——真实 id/方向以各仓 docs/agents/issue-tracker.md 为准，**勿硬编码**（无 stock Blocks spec）。批量返 {total,succeeded,failed,results}。失败：结构化信封按 code 分支。",
		promptSnippet: "OneDev links: add / list / remove (batch-aware, foolproof)",
		parameters: Type.Object({
			action: StringEnum(["add", "list", "remove"], { description: "Links action" }),
			ref: Type.Optional(Type.String({ description: "list: issue reference" })),
			project: projectScopeParam(),
			source: Type.Optional(
				Type.String({ description: "add: source issue ref (parent side) single" })
			),
			target: Type.Optional(Type.String({ description: "add: target issue ref single" })),
			specId: Type.Optional(
				Type.Number({
					description:
						'add: link spec id (stock: 1="Sub Issues", 2="Related"; >2 = instance-customized, see docs/agents/issue-tracker.md) single',
				})
			),
			linkId: Type.Optional(Type.Number({ description: "remove: link id from list" })),
			account: accountParam(),
			links: Type.Optional(
				Type.Array(
					Type.Object({
						source: Type.String({ description: "source issue ref (parent side)" }),
						target: Type.String({ description: "target issue ref" }),
						specId: Type.Optional(Type.Number({ description: "spec id, default 1" })),
					}),
					{ description: "batch add: links:[{source,target,specId?}] (batch-aware)" }
				)
			),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "add": {
						if (params.links && params.links.length > 0) {
							const batch = await linksOps.addLinksBatch(cli, params.links, params.project);
							return JSON.stringify(
								{
									batch: true,
									...batch,
									hint:
										batch.failed > 0
											? `成功 ${batch.succeeded}/${batch.total}，失败 ${batch.failed}：常见原因：Sub Issues 1:N 已有父节点请用 Related(2)`
											: `批量链接成功 ${batch.succeeded}/${batch.total}`,
								},
								null,
								2
							);
						}
						if (!params.source || !params.target)
							return "error: action=add requires source + target (或批量 links:[{source,target}])";
						const r = await linksOps.addLink(cli, {
							source: params.source,
							target: params.target,
							specId: params.specId,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "list": {
						if (!params.ref) return "error: action=list requires ref";
						const r = await linksOps.listLinks(cli, {
							ref: params.ref,
							defaultProject: params.project,
						});
						return JSON.stringify(r, null, 2);
					}
					case "remove": {
						if (params.linkId === undefined) return "error: action=remove requires linkId";
						await linksOps.removeLink(cli, params.linkId);
						return JSON.stringify({ removed: params.linkId }, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_pulls: list / get (read-only v1)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_pulls",
		label: "OneDev Pull Requests",
		description:
			"onedev_pulls(action[, ...]) — OneDev PR（v1 只读）：list（query 可选）/ get（pullId）。触发：查 PR 列表/详情、找 review 目标。关键契约：pullId 是内部 id，需先 list 解析；query 用 OneDev 语法。失败：结构化信封按 code 分支；404 → id 无效。",
		promptSnippet: "OneDev pulls: list / get",
		parameters: Type.Object({
			action: StringEnum(["list", "get"], { description: "Pulls action" }),
			query: Type.Optional(Type.String({ description: "list: OneDev query criteria" })),
			pullId: Type.Optional(Type.Number({ description: "get: internal pull request id" })),
			limit: Type.Optional(Type.Number({ description: "list: max pulls", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "get") {
					if (params.pullId === undefined) return "error: action=get requires pullId";
					return JSON.stringify(await pullsOps.getPull(cli, params.pullId), null, 2);
				}
				return JSON.stringify(
					await pullsOps.listPulls(cli, { query: params.query, limit: params.limit }),
					null,
					2
				);
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_builds: list / get / logs (OneDev-specific)
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_builds",
		label: "OneDev Builds",
		description:
			"onedev_builds(action[, ...]) — OneDev CI 构建：list（query 可选）/ get（buildId）/ logs（buildId，流式解码为文本）。触发：查构建状态/结果/日志、PR 构建搜索迭代。关键契约：logs 是流式全量（finished 构建整段 + 末 ~1000 条），**不支持 offset/count 切片**——要截取需自己对文本切片。失败：结构化信封按 code 分支；404 → buildId 无效。",
		promptSnippet: "OneDev builds: list / get / logs",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "logs"], { description: "Builds action" }),
			buildId: Type.Optional(Type.Number({ description: "get/logs: internal build id" })),
			query: Type.Optional(Type.String({ description: "list: OneDev query criteria" })),
			limit: Type.Optional(Type.Number({ description: "list: max builds", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "list":
						return JSON.stringify(
							await buildsOps.listBuilds(cli, { query: params.query, limit: params.limit }),
							null,
							2
						);
					case "get": {
						if (params.buildId === undefined) return "error: action=get requires buildId";
						return JSON.stringify(await buildsOps.getBuild(cli, params.buildId), null, 2);
					}
					case "logs": {
						if (params.buildId === undefined) return "error: action=logs requires buildId";
						return await buildsOps.getBuildLogs(cli, params.buildId);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_search: raw OneDev issue query
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_search",
		label: "OneDev Search",
		description:
			'onedev_search(q[, project][, limit]) — OneDev issue 查询语言搜索。触发：复杂筛选（状态+标题+字段组合）单次拿结果。关键契约：字段名**和**值都要双引号（例：`"State" is "Open"`）；可选 project 限定范围。失败：结构化信封按 code 分支；语法错 → VALIDATION。',
		promptSnippet: "OneDev search: issue query language",
		parameters: Type.Object({
			q: Type.String({ description: "Raw OneDev query criteria" }),
			project: Type.Optional(Type.String({ description: "scope results to a project path" })),
			limit: Type.Optional(Type.Number({ description: "max hits", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				const r = await searchOps.searchIssues(cli, {
					q: params.q,
					project: params.project,
					limit: params.limit,
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_ready: wayfinder frontier query
	// open + no unclosed blocking deps + unassigned
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_ready",
		label: "OneDev Ready",
		description:
			'onedev_ready(project[, ...]) — wayfinder frontier：非终态（closedStates 配置，默认 ["Closed"]）+ 未指派 + （blockingSpecIds 给定时）无开放阻塞链。排除 wayfinder:map 根工单及有 Sub Issues 的父工单，仅返可认领的叶子工单。触发：wayfinder 地图推进——找可认领 ticket、查 ready frontier；支持 titlePrefix/query 服务端过滤。关键契约：blockingSpecIds 是实例配置的 link spec id（stock OneDev 无专门 blocking），方向性——仅入边阻塞，SOURCE 侧开放邻居不阻塞。失败：结构化信封按 code 分支。',
		promptSnippet: "OneDev ready: open+unassigned+unblocked frontier",
		parameters: Type.Object({
			project: Type.String({ description: "project path to scan" }),
			blockingSpecIds: Type.Optional(
				Type.Array(Type.Number(), {
					description:
						'link spec ids treated as "blocking" (directional: only incoming edges block — an open SOURCE-side neighbor never blocks); omit to skip blocking filter',
				})
			),
			limit: Type.Optional(Type.Number({ description: "max ready issues returned", default: 50 })),
			titlePrefix: Type.Optional(
				Type.String({ description: 'ready: optional `"Title" contains "<prefix>"` filter' })
			),
			query: Type.Optional(
				Type.String({ description: "ready: extra raw OneDev query criteria (and-appended last)" })
			),
			closedStates: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'ready: terminal state names to exclude (defaults from config closedStates, ["Closed"])',
				})
			),
			verbose: verboseParam(),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				const r = await readyOps.readyIssues(cli, {
					project: params.project,
					blockingSpecIds: params.blockingSpecIds,
					limit: params.limit,
					verbose: params.verbose,
					// F (vNext): config-injected terminal states when not overridden per call.
					...(params.closedStates
						? { closedStates: params.closedStates }
						: { closedStates: stateConfig().closedStates }),
					...(params.titlePrefix ? { titlePrefix: params.titlePrefix } : {}),
					...(params.query ? { query: params.query } : {}),
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});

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
