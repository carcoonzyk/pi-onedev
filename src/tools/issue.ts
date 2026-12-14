/**
 * 工具注册：`onedev_issue`（Tier-1 核心中枢，子母工单一等公民）。
 * 整合 create/get/update/close/reopen/list，原生支持：
 *   - parentRef：创建时直挂父工单（自动建立 Spec 1 Sub Issues 关联）；
 *   - subIssues：创建时一键批量派生挂载子单（pi-onedev#218：经内部批量模块的 `decompose`，
 *     单条失败进 `failures[]` 而不是只剩 stderr）；
 *   - method：读方法枚举（get / get_comments / get_sub_issues / get_parent / get_fields）
 *     ——`get` 自带 has_parent / has_children / sub_issues_summary 拓扑速判；
 *     `get_sub_issues` 的 `depth` 支持真递归（`"all"`，带 MAX_NODES 熔断）；
 *   - tree: true：**已废弃的等价别名**，等价于 `method:"get_sub_issues"` + `depth:"all"`
 *     （同一份实现，不是第二套）；
 *   - Map Guard：内置守护防止服务端工作流自动连带关闭父地图。
 *   - targetState（pi-onedev#156）：`update` 的第三类写入——状态流转到 config 允许的**任意**状态
 *     （In Progress / In Review 等），解析与 closed 守卫零 HTTP 在 `../issues/state-target.ts`。
 *   - claim / link / search（pi-onedev#213）：从 `onedev_act` **回并**工单域——同一实体、同一信封
 *     （`#204` 判据 = 失败信封族；`#13558` §3 的 issue 叶 10 槽）。`search` 不再有第二套投影：
 *     它与 `list` 共用 `issueWindow` 这一条读路径（旧 `src/search.ts` 随本票删除）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as assigneesOps from "../assignees.js";
import { type OneDevClient, OneDevError } from "../client.js";
// pi-onedev#218：批量路径的唯一实现住在内部批量模块里（不是第二套入口）。
import { closeBatch, getTree } from "../codemode.js";
import { briefGlobalIssues } from "../issues/brief.js";
import type { DescriptionEdit } from "../issues/description-edits.js";
import { fieldsParamDescription, knownFieldNames } from "../issues/known-fields.js";
import { type ListIssuesOpts, listIssuesDetailed } from "../issues/query.js";
import { READ_METHODS, issueRead, resolveReadMethod } from "../issues/read-ops.js";
import {
	assertCommentRequiresTarget,
	resolveStartState,
	resolveTransitionTarget,
	stateCandidatesFrom,
} from "../issues/state-target.js";
import {
	TEMPLATE_KINDS,
	describeIssueTemplates,
	renderIssueTemplate,
} from "../issues/templates.js";
import { reopenIssue } from "../issues/transition.js";
import { updateIssue } from "../issues/update.js";
import * as linksOps from "../links.js";
import { assertParamFace } from "../runtime/param-face.js";
import { StringEnum, accountParam, verboseParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run, stateConfig } from "../tool-runtime.js";
import { createIssueFlow } from "./issue-create.js";

/**
 * 工单叶的**能力槽全集**（10 槽 = 生命周期 7 + 从 `onedev_act` 回并的 `claim`/`link`/`search`，
 * `#13558` §3 的算术）。schema 的 `action` 枚举与工具描述都从这里派生 ⇒ 没有第二份手写清单。
 */
const ISSUE_ACTIONS = [
	"get",
	"create",
	"update",
	"close",
	"reopen",
	"list",
	"template",
	"claim",
	"link",
	"search",
] as const;

/**
 * `list` 与 `search` 的**唯一**读路径（`#204` 判据③：同一被查对象只许一条最短路径）。
 *
 * `search` 只是「必须给 `query` 的 `list`」：两者都走这里 ⇒ 信封**逐键相同**
 * （`{returned, truncated, nextOffset, issues, hint?}`），不再有第二套 `{count, issues}`
 * 投影——旧 `src/search.ts` 随 pi-onedev#213 删除，删掉的正是那个重复投影。
 */
async function issueWindow(cli: OneDevClient, opts: ListIssuesOpts): Promise<string> {
	const { issues, hint, returned, truncated, nextOffset } = await listIssuesDetailed(cli, opts);
	const { briefs, hint: urlHintHint } = await briefGlobalIssues(cli, issues, opts.project ?? null);
	const hints = [hint, urlHintHint].filter((h): h is string => Boolean(h));
	// `#112`：完整性契约 {returned, truncated, nextOffset}（单一真相在 list-envelope.ts）。
	return JSON.stringify(
		{
			returned,
			truncated,
			nextOffset,
			issues: briefs,
			...(hints.length > 0 ? { hint: hints.join("；") } : {}),
		},
		null,
		2
	);
}

export function registerIssueTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_issue",
		label: "OneDev Issue",
		description: `onedev_issue(action[, ...]) — 编排 OneDev 工单生命周期与子母工单中枢。action: ${ISSUE_ACTIONS.join(" | ")}。特性：① create 支持 parentRef 直挂父工单或 subIssues 批量派生；② get 用 method 选读法：get(默认，带 has_parent/has_children/sub_issues_summary 速判) | get_comments | get_sub_issues(depth=1 或 "all" 真递归，超 MAX_NODES 回 truncated:true) | get_parent | get_fields；③ get 输出用 include/exclude 字段族裁剪（verbose 是 include:["all"] 的语法糖）；④ close 支持单个 ref 或批量 refs 并内置 Map Guard 守护；⑤ update 支持 descriptionEdits 锚点外科编辑（每个 oldText 必须恰好命中一次，否则零写入）；⑥ template 零 HTTP 渲染内置工单模板骨架（map/research/task，支持变量填充），create 可自动回填；⑦ fields 是工单字段（${knownFieldNames()} 与本实例字段池同名，非「自定义」专属）：create/update 写入（写后回读校验），close/reopen 是工作流 promptFields；非法值/不存在的字段 ⇒ VALIDATION 信封点名字段并列可选值；⑧ update 支持 targetState（真名或 config states 别名）+ comment 留痕：别名解析与 closed 守卫零 HTTP（关单入口只允许 close，Map Guard 因而不可绕过）；已在目标态 ⇒ 零 POST + noop:true；流转后回读，被实例自动流转改写 ⇒ stateWarning；⑨ claim 认领（pi-onedev#213，从 onedev_act 回并；防竞争：写前复查 + 写后回读）+ 可选 start:true 认领成功后切到 config states.inProgress（失败分离：claimed:true + stateWarning）；⑩ link 关系边（add/list/remove，list 用 view: blocked_by|blocking|all，每条边带 direction/peerRef/peerState/open；add/remove 用 relation 换算 source=blocker/target=blocked，旧 specId 形态保留；source===target 自环拒绝）；⑪ search（与 list **同一被查对象、同一条读路径**，信封逐键相同，只是 query 必填）。`,
		promptSnippet: "OneDev issue lifecycle & sub-issues tree management",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）；信封粒度见 `../tool-runtime.ts`。
		exposure: "deferred",
		parameters: Type.Object({
			action: StringEnum(ISSUE_ACTIONS, {
				description: `Issue action: ${ISSUE_ACTIONS.join(" | ")}`,
			}),
			account: accountParam(),
			project: Type.Optional(Type.String({ description: "项目路径 (例如 'my-proj')" })),
			ref: Type.Optional(Type.String({ description: "工单引用 (例如 'proj#12')" })),
			title: Type.Optional(Type.String({ description: "工单标题" })),
			description: Type.Optional(Type.String({ description: "工单正文 markdown" })),
			descriptionEdits: Type.Optional(
				Type.Array(
					Type.Object({
						oldText: Type.String({
							description: "锚点：必须在原始正文里恰好命中一次（0 次 / ≥2 次 ⇒ 报错且零写入）",
						}),
						newText: Type.String({ description: "替换文本（删除片段用空字符串）" }),
					}),
					{
						description:
							"update: 锚点外科编辑列表，与 description 互斥。所有 edits 对同一份原始正文匹配（非增量），命中区间重叠也会被拒；原子：一次 GET → 全或无 splice → 一次 POST",
					}
				)
			),
			templateKind: Type.Optional(
				StringEnum(TEMPLATE_KINDS, {
					description:
						"template/create: 内置模板 kind。action=template 时不传则返回模板目录；action=create 时不传 description 则由它自动回填正文",
				})
			),
			templateVars: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description:
						"template/create: 模板变量表。未知变量名 / 必填缺失 ⇒ VALIDATION；可选变量缺失渲染为 <!-- TODO(name) -->",
				})
			),
			descriptionMode: Type.Optional(
				StringEnum(["replace", "append"], {
					description:
						'update: 正文写入模式。"replace"(默认)=整篇覆盖；"append"=先读当前正文再追加（用空行分隔，非原子读改写）。不传 descriptionMode 时行为与旧版完全一致',
				})
			),
			parentRef: Type.Optional(
				Type.String({ description: "create: 直挂的父工单引用 (自动建立 Spec 1 Sub Issues)" })
			),
			method: Type.Optional(
				StringEnum(READ_METHODS, {
					description:
						'get: 读方法。"get"(默认)=单票+拓扑速判；"get_comments"=评论窗口；"get_sub_issues"=子票树（配 depth）；"get_parent"=父票；"get_fields"=字段值（本实例字段池全集）',
				})
			),
			depth: Type.Optional(
				Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("all")], {
					description:
						'get/sub_issues: 展开层数。数字=层数（默认 1）；"all"=递归到底（节点预算 MAX_SUB_ISSUE_NODES，超限 truncated:true）',
				})
			),
			tree: Type.Optional(
				Type.Boolean({
					description:
						'get: 已废弃别名，等价于 method:"get_sub_issues" + depth:"all"（同一份实现；与 method 同传且不等价时报错）',
				})
			),
			subIssues: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ description: "子工单标题" }),
						description: Type.Optional(Type.String({ description: "子工单正文" })),
					}),
					{ description: "create: 批量为当前工单派生挂载的子工单列表" }
				)
			),
			refs: Type.Optional(Type.Array(Type.String(), { description: "close: 批量关闭的工单列表" })),
			comment: Type.Optional(
				Type.String({
					description:
						"close/reopen/update(targetState): 流转留痕评论。update 侧只在带 targetState 时有意义（孤立 comment ⇒ 零 HTTP VALIDATION）",
				})
			),
			confidential: Type.Optional(
				Type.Boolean({
					description:
						"create/update: 密级开关（走已验证的 POST /issues/{id}/confidential，写后回读校验）。read 侧恒带 confidential 字段",
				})
			),
			// pi-onedev#151：字段清单与三段路标由 `KNOWN_ISSUE_FIELDS` 渲染，文案里不手写第二份。
			fields: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), {
					description: fieldsParamDescription(),
				})
			),
			closeMap: Type.Optional(
				Type.Boolean({ description: "close: 允许关闭 wayfinder 主地图（Type 含 map）而不触发复活" })
			),
			targetState: Type.Optional(
				Type.String({
					description:
						"update: 状态流转目标（**真名或 config states 别名**，如 inProgress / In Review）。解析：states 别名表（大小写不敏感）→ 原样透传。**不得指向 closedStates 内任何状态**（零 HTTP VALIDATION，指路 close：关单唯一入口，Map Guard 因此不被绕过）；目标态已是当前态 ⇒ 零 POST、noop:true、comment 不写；流转后**回读**，被实例自动流转改写 ⇒ stateWarning；**有子票的票**另带 derivationWarning（实例里父票状态由子票派生，手工设置可能被覆盖）；**有父票的票（即子票）**另带 parentWarning 并**点名父票 web 引用**（`path#number`：为父票补 1 次 GET 取编号；该 GET 失败 ⇒ 退回 internal id 并注明解析失败，**流转照常成功**）（推进子票会连带把父票一起推走并在父票上留自动评论）。两个告警均只在命中时**存在**，共用同一次 links GET（带 targetState ⇒ 1 次，其中有父票 ⇒ 共 2 次）",
				})
			),
			state: Type.Optional(Type.String({ description: "list: 状态过滤 ('Open'/'Closed')" })),
			query: Type.Optional(
				Type.String({
					description:
						"list/search: OneDev 查询语法（list 作附加过滤；search 必填，缺 ⇒ 零 HTTP 报错）",
				})
			),
			limit: Type.Optional(
				Type.Number({ description: "list: 最大返回条数 (默认 50)", default: 50 })
			),
			offset: Type.Optional(
				Type.Number({
					description:
						"list: 0-based offset for single-page windowing (when provided, bypasses continuation loop; count is clamped to <=100)",
				})
			),
			verbose: verboseParam({
				description:
					'get: include:["all"] 的语法糖（全字段族）；不得与 include/exclude 同传。其他 action 忽略',
			}),
			include: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"get: 字段族白名单（替代裸 verbose）。合法值：description | fields | counts | comments | links | tree | hygiene | all；未知值报错并列合法值。与 exclude/verbose 互斥",
				})
			),
			exclude: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"get: 在默认集（fields + counts）上减去字段族。合法值同 include；不可与 include/verbose 同传",
				})
			),
			// —— 从 onedev_act 回并（pi-onedev#213）：参数名与语义逐个等价，不改名、不收窄 ——
			user: Type.Optional(
				Type.String({ description: "claim: 指定认领者用户名 (默认当前登录账号)" })
			),
			start: Type.Optional(
				Type.Boolean({
					description:
						"claim: 认领成功后把票切到 config states.inProgress（如 In Progress）。失败分离：认领成功 + 流转失败 ⇒ claimed:true + stateWarning（不把整个 claim 判失败）；未配置 states.inProgress ⇒ 零 HTTP VALIDATION",
				})
			),
			linkAction: Type.Optional(
				StringEnum(["add", "list", "remove"], { description: "link: 子动作 add | list | remove" })
			),
			source: Type.Optional(
				Type.String({ description: "link add: source 工单引用 (阻塞者/父侧)" })
			),
			target: Type.Optional(
				Type.String({ description: "link add: target 工单引用 (被阻塞者/子侧)" })
			),
			specId: Type.Optional(
				Type.Number({
					description:
						"link add: 旧形态 specId (1=Sub, 2=Related, 3=Blocks)。语义化优先，见 relation",
					default: 1,
				})
			),
			linkId: Type.Optional(Type.Number({ description: "link remove: 关系链接 ID" })),
			relation: Type.Optional(
				StringEnum(["blocked_by", "blocking"], {
					description:
						'link add/remove: 语义化依赖关系，调用方不再面对 specId。subject=source、peer=target；"blocked_by"=我被 target 阻塞（换算成 source=target/target=source），"blocking"=我阻塞 target。内部恒用 Blocks(specId 3)',
				})
			),
			view: Type.Optional(
				StringEnum(["blocked_by", "blocking", "all"], {
					description:
						"link list: 依赖视角（默认 all）。blocked_by=别人阻塞我（入边），blocking=我阻塞别人（出边）；每条边带 direction/peerRef/peerState/open。方向由 sourceId 本地判定，不靠 specId",
				})
			),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：未知键 / 跨 action 的键 ⇒ 零 HTTP VALIDATION，点名并
				// 列合法键。判据的唯一事实源是 `../runtime/param-face.ts` 的 `action → allowed params`
				// 映射 —— `descriptionEdits`（只 update）与 `start`（只 claim，`#156`）两条手写守卫
				// 也收进那张表，不再各写一遍。
				assertParamFace("onedev_issue", params);
				// #81：template 是**纯本地渲染**（零 HTTP / 零凭据）⇒ 必须在 makeClient 之前返回。
				// 不带 templateKind ⇒ 返回模板目录（自省），而**不**猜一个默认模板。
				if (params.action === "template") {
					if (params.templateKind === undefined)
						return JSON.stringify({ templates: describeIssueTemplates() }, null, 2);
					return JSON.stringify(
						renderIssueTemplate(params.templateKind, params.templateVars),
						null,
						2
					);
				}
				const cli = await makeClient(params.account, signal);
				switch (params.action) {
					case "create": {
						if (!params.project || !params.title) {
							return "error: action=create requires project + title";
						}
						// 建档流程（前置校验链 → 建单 → parent 关联 → 批量子票）在 ./issue-create.ts；
						// 子票那一段的实现是内部批量模块的 `decompose`（pi-onedev#218：只有一处）。
						return createIssueFlow(cli, {
							project: params.project,
							title: params.title,
							description: params.description,
							confidential: params.confidential,
							// pi-onedev#61：字段透传 POST /issues 的 fields 键（create 侧口径见 known-fields.ts
							// 的 fieldsCreateDescription：先校验再建单，非法值不留半张票）。
							fields: params.fields,
							parentRef: params.parentRef,
							subIssues: params.subIssues,
							templateKind: params.templateKind,
							templateVars: params.templateVars,
						});
					}
					case "get": {
						if (!params.ref) return "error: action=get requires ref";
						const method = resolveReadMethod(params.method, params.tree);
						// `tree:true` 的别名语义：method=get_sub_issues + depth="all"（同一份实现）。
						const depth = params.depth ?? (params.tree ? "all" : undefined);
						// pi-onedev#218：子票树经内部批量模块（= 读面 `get_sub_issues` 的同一份实现，
						// 输出逐字节相等）；其余读法继续走 `issueRead`。
						if (method === "get_sub_issues") {
							return getTree(cli, params.ref, { defaultProject: params.project, depth }, signal);
						}
						const cfg = stateConfig();
						return issueRead(cli, {
							ref: params.ref,
							project: params.project,
							method,
							depth,
							limit: params.limit,
							offset: params.offset,
							verbose: params.verbose,
							include: params.include,
							exclude: params.exclude,
							closedStates: cfg.closedStates,
						});
					}
					case "close": {
						const cfg = stateConfig();
						// #156 约束 5：候选集 = 别名表 + closedStates + reopenState（单一构造源在 state-target.ts）。
						const candidates = stateCandidatesFrom(cfg);
						const targets = params.refs ?? (params.ref ? [params.ref] : []);
						if (targets.length === 0) return "error: action=close requires ref or refs:[]";
						// pi-onedev#218：批量关单经内部批量模块（唯一实现仍是 `closeIssue`）；候选集/
						// 字段/Map Guard 开关原样递下去，406 候选集因此与改前逐字段相同。
						const r = await closeBatch(
							cli,
							targets,
							{
								comment: params.comment,
								fields: params.fields,
								defaultProject: params.project,
								stateCandidates: candidates,
								closeMap: params.closeMap,
								reopenState: cfg.reopenState,
							},
							signal
						);
						return JSON.stringify(r, null, 2);
					}
					case "reopen": {
						if (!params.ref) return "error: action=reopen requires ref";
						const cfg = stateConfig();
						const candidates = stateCandidatesFrom(cfg);
						const r = await reopenIssue(cli, params.ref, params.comment, params.project, {
							reopenState: cfg.reopenState,
							stateCandidates: candidates,
							fields: params.fields,
						});
						return JSON.stringify(r, null, 2);
					}
					case "update": {
						if (!params.ref) return "error: action=update requires ref";
						// #156：零 HTTP 校验链（在任何请求之前）。约束 2 先判（comment 无流转无处安放），
						// 再解析别名 + 约束 1（closed 守卫），于是被拒绝的调用**一个请求都不发**。
						assertCommentRequiresTarget(params.comment, params.targetState);
						const cfg = stateConfig();
						const targetState =
							params.targetState !== undefined
								? resolveTransitionTarget(params.targetState, cfg)
								: undefined;
						const r = await updateIssue(
							cli,
							params.ref,
							{
								title: params.title,
								description: params.description,
								// pi-onedev#92：能力(a)与可达性(b)的接线段——不传则仍是 replace。
								descriptionMode: params.descriptionMode,
								// pi-onedev#42：锚点外科编辑（与 description 互斥，全或无）。
								descriptionEdits: params.descriptionEdits as DescriptionEdit[] | undefined,
								// pi-onedev#66：密级写（写后回读校验）。
								confidential: params.confidential,
								// pi-onedev#61：字段走独立端点（整体替换 + 写后回读）。
								fields: params.fields,
								// pi-onedev#156：状态流转（**已解析的真名**；别名不会落到 wire 上）。
								targetState,
								comment: params.comment,
							},
							params.project,
							{ stateCandidates: stateCandidatesFrom(cfg) }
						);
						return JSON.stringify(r, null, 2);
					}
					case "claim": {
						if (!params.ref) return "error: action=claim requires ref";
						// #156：start 的目标态**只从 config 来**（`states.inProgress`，不硬编码 In Progress）。
						// 未配置 ⇒ 零 HTTP VALIDATION（不猜默认名，也不静默无操作）。
						const startState = params.start === true ? resolveStartState(stateConfig()) : undefined;
						const r = await assigneesOps.claimIssue(cli, {
							ref: params.ref,
							user: params.user,
							defaultProject: params.project,
							...(startState !== undefined ? { startState } : {}),
						});
						return JSON.stringify(r, null, 2);
					}
					case "link": {
						const sub = params.linkAction ?? "add";
						if (sub === "add") {
							if (!params.source || !params.target) {
								return "error: link add requires source + target";
							}
							const r = await linksOps.addLink(cli, {
								source: params.source,
								target: params.target,
								...(params.relation ? { relation: params.relation } : {}),
								specId: params.specId,
								defaultProject: params.project,
							});
							return JSON.stringify(r, null, 2);
						}
						if (sub === "list") {
							if (!params.ref) return "error: link list requires ref";
							const r = await linksOps.listLinks(cli, {
								ref: params.ref,
								defaultProject: params.project,
								...(params.view ? { view: params.view } : {}),
							});
							return JSON.stringify(r, null, 2);
						}
						if (sub === "remove") {
							if (params.linkId) {
								await linksOps.removeLink(cli, params.linkId);
								return JSON.stringify({ success: true, removedLinkId: params.linkId }, null, 2);
							}
							// #91：语义化删除（relation + 对端），不必先 list 记 linkId。
							if (params.relation) {
								if (!params.ref || !params.target)
									return "error: link remove with relation requires ref + target（ref=主体，target=对端）";
								const r = await linksOps.removeLinkByRelation(cli, {
									ref: params.ref,
									target: params.target,
									relation: params.relation,
									defaultProject: params.project,
								});
								return JSON.stringify(r, null, 2);
							}
							return "error: link remove requires linkId，或 relation + ref + target";
						}
						return `unknown linkAction: ${String(sub)}`;
					}
					case "search": {
						// `#204` 判据③：`search` 是「必须给 query 的 list」——**同一个** issueWindow，
						// 于是信封逐键相同；`{count, issues}` 那套第二投影随 `src/search.ts` 一起删了。
						if (!params.query) return "error: action=search requires query";
						return issueWindow(cli, {
							project: params.project,
							query: params.query,
							limit: params.limit,
						});
					}
					case "list": {
						// 与 `search` 共用同一条读路径（同一信封），见 `issueWindow` 头注。
						return issueWindow(cli, {
							project: params.project,
							state: params.state,
							query: params.query,
							limit: params.limit,
							offset: params.offset,
						});
					}
					default:
						return `unknown action: ${String(params.action)}`;
				}
			});
		},
	});
}
