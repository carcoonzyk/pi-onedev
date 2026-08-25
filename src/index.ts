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
			"OneDev identity/connection context. actions: whoami (current user+server), health (connectivity self-check), config (resolved account config, no tokens). Optional account selects a configured account.",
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
			"OneDev projects. actions: list (paged briefs with cloneUrl/sshUrl/webUrl), get (by numeric id or flat projectPath), create (name [+description] -> cloneUrl/sshUrl/webUrl). OneDev uses flat projectPath (e.g. a/b/c), not Gitea owner/repo; derive cloneUrl as <server>/<path>.git. Gitea path maps 1:1 to OneDev path.",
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
			'OneDev issues. actions: list(filters: project/state/query), get(ref), create(project,title[,description] OR batch issues:[{title,description,project?}]), update(ref,[title],[description],[descriptionMode] OR batch updates), close(refs:string[],[comment]) batch-aggregated, reopen(ref,[comment]). refs use "projectPath#number". Batch returns {total,succeeded,failed,results}傻瓜化. close is batch-breaking: pass refs:["a#1","b#2"], success items are op briefs, failure items are {ref,code,message}; partial failure never aborts the rest. Custom fields ride along on get. close/reopen 幂等：目标态已是当前态时返回 {ref, noop: true, state, title, urlHint} 成功（不发请求，聚合计入 succeeded）。',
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
			comment: Type.Optional(Type.String({ description: "close/reopen: transition comment" })),
			limit: Type.Optional(
				Type.Number({
					description:
						"list: max issues (values >100 are clamped to the OneDev server ceiling 100; a hint is returned when clamping happens)",
					default: 50,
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
						// #18: limit clamped to the server ceiling (100) client-side; hint
						// surfaces whenever clamping happened. offset = single-page window.
						const { issues, hint } = await issuesOps.listIssuesDetailed(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit,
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
			"OneDev issue comments. actions: add(ref, content) OR batch comments:[{ref,content}], list(ref [,limit]). Single and batch both work (batch returns {total,succeeded,failed,results}傻瓜化). Posted as the authenticated account user.",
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
			"OneDev issue assignees. actions: get(ref), set(ref,users[]), clear(ref), claim(ref[,user]) — claim checks unassigned, re-checks a fresh snapshot right before writing (concurrent claim -> contention report, never overwrites), sets, then re-reads to verify; contention returns who holds it and since when instead of failing silently.",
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
			'OneDev issue links. actions: add(source,target[,specId] OR batch links:[{source,target,specId?}]), list(ref), remove(linkId). Batch returns {total,succeeded,failed,results}傻瓜化. Stock link specs (DefaultDataService.java): 1="Sub Issues"/"Parent Issue" source=parent side 1:N; 2="Related" symmetric. specId>2 = instance-customized spec — real id/direction per docs/agents/issue-tracker.md (there is NO stock "Blocks" spec).',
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
			"OneDev pull requests (read-only in v1). actions: list([query]), get(pullId). Query uses OneDev syntax; pull ids are internal ids (resolve via list).",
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
			"OneDev CI builds. actions: list([query]), get(buildId), logs(buildId). Logs stream GET /streaming/build-logs/{buildId} (OneDev 16.5.x source: BuildLogStreamResource.java) decoded to text by the plugin; offset/count slicing is NOT supported (server streams whole log for finished builds, last ~1000 entries).",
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
			'Search OneDev issues with the OneDev query language. q example: `"State" is "Open" and "Title" contains "fix"` (field names AND values need double quotes). Optional project scope.',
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
			'Frontier query for wayfinder: issues in a project that are NOT in any terminal state (closedStates, default ["Closed"] from config), UNASSIGNED and (when blockingSpecIds given) have no open linked blocker via those specs. Optional titlePrefix (Title contains) and raw query passthrough. Returns ready issues with number/title/urlHint. blockingSpecIds are instance-configured link spec ids (stock OneDev ships none dedicated to blocking).',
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
			"OneDev iterations/board read-only query (v2 candidate, infra#12). actions: list(project-scoped; optional name/closed/startBefore/startAfter/dueBefore/dueAfter filters), get(iterationId). REST: GET /projects/{projectId}/iterations and GET /iterations/{id}. startDay/dueDay are epoch days (not millis). Useful for wayfinder to discover iterations and inspect one by id.",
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
