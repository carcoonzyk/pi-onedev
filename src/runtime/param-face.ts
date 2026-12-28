/**
 * **参数面白名单**（pi-onedev#216 ②；判据 = `#206` resolution 13562 §2「未知名参数 ⇒ 硬校验」）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要有这一层（病史）
 * ---------------------------------------------------------------------------
 * `onedev_comment(action:"add", ref, body)`（正确键是 `content`）曾经返回 `{}`、零评论、
 * 零 VALIDATION：宿主的 schema 校验不拦**多出来的键**，各叶的 `execute` 只读它认识的那几个
 * ⇒ 模型有理由相信调用成功了，实际是静默空操作。决议否决了"软提示"档（不阻断等于没提示），
 * 也否决了"全局放开 `additionalProperties: true`"（那连多余键都收下）。
 *
 * ---------------------------------------------------------------------------
 * 判据形状：`参数名 → 受理它的 action`
 * ---------------------------------------------------------------------------
 * 多动作工具（issue / comment / plan / meta）的参数面**按 action 变化**：`start` 只对
 * `claim` 有意义，`descriptionEdits` 只对 `update` 有意义。于是白名单不是"每个工具一张表"，
 * 而是「**每个参数**申报它被哪些 action 受理」（`"*"` = 与该工具所有 action 无关）。
 *
 * 三个由此自然成立的性质（不需要第二份清单）：
 *  - `allowedFor(tool, action)` = 申报里含该 action 或含 `"*"` 的键；
 *  - 未知键的报错能**点名它属于哪个 action**（`#156` 的 `start 只用于 action=claim` 与
 *    `#42` 的 `descriptionEdits 只用于 action=update` 两条手写守卫因此收进本表，
 *    不再是散落在各叶 `execute` 里的第二份判据）；
 *  - 参数面与注册面 schema 的**双向对账**可机器做：本表的键集 ≡ 该工具
 *    `parameters.properties` 的键集（无孤儿、无幽灵）。对账在
 *    `test/guards/param-face.guard.test.ts` 的 census 轴里，逐一 fail-closed。
 *
 * 🔴 边界（已声明，不掩盖）：`actions` 里的**未知 action 不由本模块判**——那几条判据
 * 已由各叶自己的 action 守卫（plan/meta）承担，本模块不抢答（否则报错会指错方向：
 * 用户的错是"action 名写错了"，却收到"某个参数不合法"）。
 *
 * 🔴 未登记的工具名 ⇒ 本模块 **no-op**（不猜、不半判）。判据域由上面那条 census 兜住：
 * 新增工具却忘了登记，`param-face.guard` 的键集对账当场红。
 */

import { OneDevError } from "./error.js";

/** 一个工具的参数面：`actions` 为 `null` ⇒ 单动作叶（参数与 action 无关）。 */
export interface ToolParamFace {
	/** 该工具的合法 action 名单（单动作叶为 `null`）。 */
	readonly actions: readonly string[] | null;
	/** 参数名 → 受理它的 action（`"*"` = 与该工具所有 action 无关）。 */
	readonly accepted: Readonly<Record<string, readonly string[]>>;
}

/** 「与该工具所有 action 无关」的哨兵值（作用域参数：account / project / action 自身）。 */
const ANY = "*" as const;

/**
 * 参数面**唯一事实源**（10 叶 × 各 action；`#204` 的 24 槽 × 8 叶终态 + #248 migrate 第 9 叶 + #267 settings 第 10 叶 ⇒ 26 槽）。
 *
 * 键集必须与各叶 `parameters.properties` 精确相等（census 双向对账，见文件头）。
 */
export const PARAM_FACE: Readonly<Record<string, ToolParamFace>> = {
	onedev_issue: {
		actions: [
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
		],
		accepted: {
			action: [ANY],
			account: [ANY],
			project: [ANY],
			// 读面
			ref: ["get", "update", "close", "reopen", "claim", "link"],
			method: ["get"],
			depth: ["get"],
			tree: ["get"],
			verbose: ["get"],
			include: ["get"],
			exclude: ["get"],
			// 建单面
			title: ["create", "update"],
			description: ["create", "update"],
			descriptionEdits: ["update"],
			descriptionMode: ["update"],
			confidential: ["create", "update"],
			fields: ["create", "update", "close", "reopen"],
			parentRef: ["create"],
			subIssues: ["create"],
			templateKind: ["create", "template"],
			templateVars: ["create", "template"],
			// 流转面
			refs: ["close"],
			closeMap: ["close"],
			comment: ["update", "close", "reopen"],
			targetState: ["update"],
			// 查询面
			state: ["list"],
			query: ["list", "search"],
			limit: ["get", "list", "search"],
			offset: ["get", "list"],
			// 认领面
			user: ["claim"],
			start: ["claim"],
			// 关系边面
			linkAction: ["link"],
			source: ["link"],
			target: ["link"],
			specId: ["link"],
			linkId: ["link"],
			relation: ["link"],
			view: ["link"],
		},
	},
	onedev_comment: {
		actions: ["add", "list", "edit", "delete"],
		accepted: {
			action: [ANY],
			account: [ANY],
			project: [ANY],
			ref: ["add", "list", "edit", "delete"],
			content: ["add", "edit"],
			edits: ["edit"],
			commentId: ["edit", "delete"],
			note: ["edit"],
			reason: ["delete"],
			limit: ["list"],
			offset: ["list"],
			order: ["list"],
		},
	},
	onedev_plan: {
		actions: ["iterations", "projects", "worklog", "audit"],
		accepted: {
			action: [ANY],
			account: [ANY],
			project: [ANY],
			ref: ["iterations", "projects", "worklog", "audit"],
			iterationId: ["iterations"],
			iterationAction: ["iterations"],
			iterationIds: ["iterations"],
			name: ["projects"],
			description: ["projects"],
			limit: ["iterations", "projects", "audit"],
			offset: ["audit"],
			auditOrder: ["audit"],
			worklogAction: ["worklog"],
			minutes: ["worklog"],
			note: ["worklog"],
		},
	},
	onedev_meta: {
		actions: ["context", "schema"],
		accepted: {
			action: [ANY],
			account: [ANY],
			project: [ANY],
			contextAction: ["context"],
			schemaAction: ["schema"],
			branch: ["schema"],
			maxChars: ["schema"],
		},
	},
	// 以下四叶是单动作叶（`#204` §4：一个叶一条最短路径，不设 action 开关）。
	onedev_frontier: {
		actions: null,
		accepted: {
			project: [ANY],
			mapRef: [ANY],
			depth: [ANY],
			blockingLinkNames: [ANY],
			limit: [ANY],
			titlePrefix: [ANY],
			query: [ANY],
			closedStates: [ANY],
			verbose: [ANY],
			account: [ANY],
		},
	},
	onedev_pull: {
		actions: null,
		accepted: { pullId: [ANY], query: [ANY], limit: [ANY], account: [ANY] },
	},
	onedev_build: {
		actions: null,
		accepted: {
			buildId: [ANY],
			buildLogs: [ANY],
			// pi-onedev#266：质量报告读面子形状（嵌套对象；内部字段由 tools/build 零 HTTP 校验）。
			problems: [ANY],
			tests: [ANY],
			jobs: [ANY],
			// pi-onedev#264：触发子形状（嵌套对象；内部字段由 builds.parseTrigger 零 HTTP 校验）。
			trigger: [ANY],
			wait: [ANY],
			waitTimeoutSec: [ANY],
			cancel: [ANY],
			rebuild: [ANY],
			reason: [ANY],
			query: [ANY],
			limit: [ANY],
			account: [ANY],
		},
	},
	onedev_attach: {
		actions: null,
		accepted: {
			ref: [ANY],
			attachmentPath: [ANY],
			attachmentName: [ANY],
			attachmentUrl: [ANY],
			outputPath: [ANY],
			overwrite: [ANY],
			project: [ANY],
			account: [ANY],
		},
	},
	onedev_settings: {
		actions: null,
		accepted: {
			project: [ANY],
			branch: [ANY],
			jobNames: [ANY],
			requireStrictBuilds: [ANY],
			dryRun: [ANY],
			confirm: [ANY],
			snapshot: [ANY],
			account: [ANY],
		},
	},
	onedev_migrate: {
		actions: null,
		accepted: {
			scope: [ANY],
			mode: [ANY],
			refs: [ANY],
			targetProject: [ANY],
			project: [ANY],
			commentIds: [ANY],
			targetRef: [ANY],
			deleteSource: [ANY],
			tombstone: [ANY],
			dryRun: [ANY],
			includeAttachments: [ANY],
			confirm: [ANY],
			account: [ANY],
		},
	},
};

/** 某 (工具, action) 的合法参数清单（顺序 = 表内声明序，稳定可断言）。 */
export function allowedParams(tool: string, action?: string): readonly string[] {
	const face = PARAM_FACE[tool];
	if (face === undefined) return [];
	const keys = Object.keys(face.accepted);
	// 单动作叶，或调用方还没给出 action（多动作叶自己的 action 守卫会先报错）⇒ 不看 action。
	if (face.actions === null || action === undefined) return keys;
	return keys.filter((key) => {
		const accepted = face.accepted[key];
		return accepted !== undefined && (accepted.includes(ANY) || accepted.includes(action));
	});
}

/**
 * 未知键 ⇒ 零 HTTP `VALIDATION`：点名被拒的键、点名它属于哪个 action、列出该 action 的合法键。
 *
 * 必须在 `makeClient()` **之前**调用（`#92` / `#94` 的前置校验纪律：被拒的调用一个请求都不发）。
 */
export function assertParamFace(tool: string, params: Readonly<Record<string, unknown>>): void {
	const face = PARAM_FACE[tool];
	// 未登记：no-op（判据域由 param-face.guard 的 census 双向对账兜住，见文件头）。
	if (face === undefined) return;
	const rawAction = params.action;
	const action = typeof rawAction === "string" ? rawAction : undefined;
	// 未知 action 由各叶自己的 action 守卫判（本模块不抢答，否则报错会指错方向）。
	if (face.actions !== null && action !== undefined && !face.actions.includes(action)) return;

	const allowed = allowedParams(tool, action);
	const allowedSet = new Set(allowed);
	const unknown = Object.keys(params).filter((key) => !allowedSet.has(key));
	if (unknown.length === 0) return;

	const scope = face.actions === null ? "" : `(action=${String(action)}) `;
	const ownership = unknown
		.map((key) => {
			const accepted = face.accepted[key];
			if (accepted === undefined || accepted.includes(ANY)) return "";
			return `${key} 只用于 action=${accepted.join(" | ")}`;
		})
		.filter((line) => line.length > 0);
	throw new OneDevError(
		`${tool}${scope}参数面校验失败：未知参数 ${unknown.map((k) => `"${k}"`).join("、")}（未发出任何请求）。${ownership.length > 0 ? `${ownership.join("；")}。` : ""}合法参数：${allowed.join(" / ")}`,
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: `只传该 action 支持的参数；跨 action 的键按其归属 action 传。本次被拒：${unknown.join("、")}`,
		}
	);
}
