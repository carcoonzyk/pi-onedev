/**
 * pi-onedev — OneDev integration for the Pi coding agent (v1).
 *
 * Tool surface (SPEC): onedev_context, onedev_projects, onedev_issues,
 * onedev_comments, onedev_assignees (claim), onedev_links, onedev_pulls,
 * onedev_builds, onedev_search, onedev_ready.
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
import { resolveAccount } from "./config.js";
import { resolveCredential } from "./vault.js";
import * as contextOps from "./context.js";
import { briefIssue } from "./format.js";
import * as issuesOps from "./issues.js";
import * as linksOps from "./links.js";
import * as projectsOps from "./projects.js";
import * as pullsOps from "./pulls.js";
import * as readyOps from "./ready.js";
import * as searchOps from "./search.js";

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

/** Run an op and convert any throw into a readable tool result. */
async function run(fn: () => Promise<string>): Promise<TextResult> {
	try {
		return toolResult(await fn());
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return toolResult(`pi-onedev error: ${msg}`);
	}
}

const accountParam = () =>
	Type.Optional(
		Type.String({
			description:
				"Account name from ~/.config/pi-onedev/config.json. Omit to use defaultAccount (PI_ONEDEV_TOKEN env overrides both).",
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
	// onedev_projects: list / get / create
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_projects",
		label: "OneDev Projects",
		description:
			"OneDev projects. actions: list (paged briefs), get (by numeric id or path), create (name [+description]). Note: OneDev creates code repos with issue management enabled.",
		promptSnippet: "OneDev projects: list / get / create",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "create"], { description: "Projects action" }),
			account: accountParam(),
			ref: Type.Optional(
				Type.String({ description: "get: numeric project id or path (e.g. pi-onedev-smoke)" })
			),
			name: Type.Optional(Type.String({ description: "create: project name (= path segment)" })),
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
						const full = await projectsOps.getProject(cli, String(created.id));
						return JSON.stringify({ ...created, project: full }, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_issues: list / get / create / update / close / reopen
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_issues",
		label: "OneDev Issues",
		description:
			'OneDev issues. actions: list(filters: project/state/query), get(ref), create(project,title[,description]), update(ref,[title],[description]), close(ref[,comment]), reopen(ref[,comment]). refs use "projectPath#number". Custom fields (Type/Priority/Assignees...) ride along on get.',
		promptSnippet: "OneDev issues: list / get / create / update / close / reopen",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "create", "update", "close", "reopen"], {
				description: "Issues action",
			}),
			account: accountParam(),
			project: Type.Optional(Type.String({ description: "list/create scope: project path" })),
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
			title: Type.Optional(Type.String({ description: "create/update: issue title" })),
			description: Type.Optional(Type.String({ description: "create/update: issue description" })),
			comment: Type.Optional(Type.String({ description: "close/reopen: transition comment" })),
			limit: Type.Optional(Type.Number({ description: "list: max issues", default: 50 })),
			verbose: verboseParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				switch (params.action) {
					case "list": {
						const cli = await makeClient(params.account);
						const wires = await issuesOps.listIssues(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit ?? 50,
						});
						return JSON.stringify(
							wires.map((w) => briefIssue(w, { project: params.project ?? null })),
							null,
							2
						);
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref";
						const cli = await makeClient(params.account);
						const full = await issuesOps.getIssue(cli, params.ref, params.project);
						if (!params.verbose)
							return JSON.stringify(briefIssue(full, { project: params.project }), null, 2);
						return JSON.stringify(full, null, 2);
					}
					case "create": {
						if (!params.project || !params.title)
							return "error: action=create requires project + title";
						const cli = await makeClient(params.account);
						const proj = await projectsOps.resolveProject(cli, params.project);
						const id = await issuesOps.createIssue(cli, {
							projectId: proj.id,
							title: params.title,
							description: params.description,
						});
						return JSON.stringify({ id, project: proj.path, title: params.title }, null, 2);
					}
					case "update": {
						if (!params.ref) return "error: action=update requires ref";
						if (!params.title && !params.description)
							return "error: action=update requires title and/or description";
						const cli = await makeClient(params.account);
						const wire = await issuesOps.resolveIssue(cli, params.ref, params.project);
						const changed: string[] = [];
						if (params.title !== undefined) {
							await issuesOps.updateIssueTitle(cli, wire.id, params.title);
							changed.push("title");
						}
						if (params.description !== undefined) {
							await issuesOps.updateIssueDescription(cli, wire.id, params.description);
							changed.push("description");
						}
						return JSON.stringify({ number: wire.number, updated: changed }, null, 2);
					}
					case "close":
					case "reopen": {
						if (!params.ref) return `error: action=${params.action} requires ref`;
						const cli = await makeClient(params.account);
						const r =
							params.action === "close"
								? await issuesOps.closeIssue(cli, params.ref, params.comment, params.project)
								: await issuesOps.reopenIssue(cli, params.ref, params.comment, params.project);
						return JSON.stringify(r, null, 2);
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});

	// ------------------------------------------------------------------
	// onedev_comments: add / list
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_comments",
		label: "OneDev Comments",
		description:
			"OneDev issue comments. actions: add(ref, content), list(ref [,limit]). Posted as the authenticated account user.",
		promptSnippet: "OneDev comments: add / list",
		parameters: Type.Object({
			action: StringEnum(["add", "list"], { description: "Comments action" }),
			ref: Type.String({ description: 'issue reference: "projectPath#12"' }),
			content: Type.Optional(Type.String({ description: "add: comment body (markdown)" })),
			limit: Type.Optional(Type.Number({ description: "list: max comments", default: 50 })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "add") {
					if (!params.content) return "error: action=add requires content";
					const r = await commentsOps.addComment(cli, {
						ref: params.ref,
						content: params.content,
					});
					return JSON.stringify(r, null, 2);
				}
				const r = await commentsOps.listComments(cli, { ref: params.ref, limit: params.limit });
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
			"OneDev issue assignees. actions: get(ref), set(ref,users[]), clear(ref), claim(ref[,user]) — claim first checks unassigned, sets, then re-reads to verify; contention returns who holds it and since when instead of failing silently.",
		promptSnippet: "OneDev assignees: set / clear / claim (anti-race)",
		parameters: Type.Object({
			action: StringEnum(["get", "set", "clear", "claim"], { description: "Assignees action" }),
			ref: Type.String({ description: 'issue reference: "projectPath#12"' }),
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
						return JSON.stringify(await assigneesOps.getAssignees(cli, params.ref), null, 2);
					case "set": {
						if (!params.users) return "error: action=set requires users[]";
						const r = await assigneesOps.setAssignees(cli, {
							ref: params.ref,
							users: params.users,
						});
						return JSON.stringify(r, null, 2);
					}
					case "clear": {
						const r = await assigneesOps.clearAssignees(cli, { ref: params.ref });
						return JSON.stringify(r, null, 2);
					}
					case "claim": {
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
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
	// onedev_links: add / list / remove
	// ------------------------------------------------------------------
	api.registerTool({
		name: "onedev_links",
		label: "OneDev Issue Links",
		description:
			'OneDev issue links. actions: add(source,target[,specId]), list(ref), remove(linkId). specId is instance-configured (stock: 1="Sub Issues"/"Parent Issue" source=parent side, 2="Related"); direction hints returned on list.',
		promptSnippet: "OneDev links: add / list / remove",
		parameters: Type.Object({
			action: StringEnum(["add", "list", "remove"], { description: "Links action" }),
			ref: Type.Optional(Type.String({ description: "list: issue reference" })),
			source: Type.Optional(Type.String({ description: "add: source issue ref (parent side)" })),
			target: Type.Optional(Type.String({ description: "add: target issue ref" })),
			specId: Type.Optional(
				Type.Number({ description: 'add: link spec id (default 1 = "Sub Issues")' })
			),
			linkId: Type.Optional(Type.Number({ description: "remove: link id from list" })),
			account: accountParam(),
		}),
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				switch (params.action) {
					case "add": {
						if (!params.source || !params.target)
							return "error: action=add requires source + target";
						const r = await linksOps.addLink(cli, {
							source: params.source,
							target: params.target,
							specId: params.specId,
						});
						return JSON.stringify(r, null, 2);
					}
					case "list": {
						if (!params.ref) return "error: action=list requires ref";
						const r = await linksOps.listLinks(cli, { ref: params.ref });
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
			"OneDev CI builds. actions: list([query]), get(buildId), logs(buildId[,offset,count]). Logs endpoint follows docs.onedev.io; unverified on instances without builds.",
		promptSnippet: "OneDev builds: list / get / logs",
		parameters: Type.Object({
			action: StringEnum(["list", "get", "logs"], { description: "Builds action" }),
			buildId: Type.Optional(Type.Number({ description: "get/logs: internal build id" })),
			query: Type.Optional(Type.String({ description: "list: OneDev query criteria" })),
			offset: Type.Optional(Type.Number({ description: "logs: byte/line offset", default: 0 })),
			count: Type.Optional(Type.Number({ description: "logs: max size", default: 2000 })),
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
						return await buildsOps.getBuildLogs(cli, {
							buildId: params.buildId,
							offset: params.offset,
							count: params.count,
						});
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
			"Frontier query for wayfinder: issues in a project that are Open, UNASSIGNED and (when blockingSpecIds given) have no OPEN linked blocker via those specs. Returns ready issues with number/title/urlHint. blockingSpecIds are instance-configured link spec ids (stock OneDev ships none dedicated to blocking).",
		promptSnippet: "OneDev ready: open+unassigned+unblocked frontier",
		parameters: Type.Object({
			project: Type.String({ description: "project path to scan" }),
			blockingSpecIds: Type.Optional(
				Type.Array(Type.Number(), {
					description:
						'link spec ids treated as "blocking" (checked symmetrically); omit to skip blocking filter',
				})
			),
			limit: Type.Optional(Type.Number({ description: "max ready issues returned", default: 50 })),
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
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});
}
