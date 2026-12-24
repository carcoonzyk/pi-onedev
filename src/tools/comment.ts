/**
 * 工具注册：`onedev_comment`（Tier-1 记忆留痕中枢）。
 * 支持 add / list / edit / delete，用于将重大架构决议 (ADR)、反转铁证与门禁测试证据沉淀至工单评论。
 *
 * 🔴 edit / delete 不是薄 HTTP 壳（pi-onedev#98 / #99；#88 实测服务端零审计 + 硬删）：
 *   - edit  = 就地改 + **同事务追加一条 append-only 更正评论**（写不进去就回滚）；
 *   - delete = **默认关闭** + 显式 reason(>=10) + 拒删决议/更正/墓碑 + 删除后必留墓碑。
 * 两个动作都把策略门放在 ops 层（./comments-lifecycle.ts —— 单独成文件是因为塞回
 * comments.ts 会把那个文件推过 500 行硬线，#45 尺寸门禁），本文件只负责接线与参数透传。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as lifecycleOps from "../comments-lifecycle.js";
import * as commentsOps from "../comments.js";
import { assertParamFace } from "../runtime/param-face.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

export function registerCommentTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_comment",
		label: "OneDev Comment",
		description:
			"onedev_comment(action[, ...]) — 沉淀 OneDev 工单留痕中枢。action: add | list | edit | delete。触发场景：动手前立项、重大架构决策（ADR）、排障反转铁证与测试门禁证据沉淀。未沉淀至工单评论的技术推演生命周期为 0。edit 就地改正并**自动追加一条更正评论**（服务端编辑零审计，痕迹只能由本工具补）；局部改请用 edits 锚点批（对原正文匹配、不增量、不重叠、行尾空白是唯一宽容项，且 revisionCount 作效果证明）；delete **默认关闭**且删除后必留不含原文的墓碑。",
		promptSnippet: "OneDev issue comment & evidence anchor",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			action: StringEnum(["add", "list", "edit", "delete"], {
				description: "Comments action: add | list | edit | delete",
			}),
			ref: Type.String({ description: '工单引用: "projectPath#12" 或结合 project 的 "#12"' }),
			content: Type.Optional(
				Type.String({
					description:
						"add/edit: 评论正文 (markdown 格式)。edit 时为**新正文**（裸字符串上线，不会被再包一层引号）；与 edits 互斥",
				})
			),
			edits: Type.Optional(
				Type.Unknown({
					description:
						"edit: 锚点外科编辑（与 content 互斥）。数组 [{oldText,newText}] / 单个 {oldText,newText} 对象 / JSON 字符串形态都接受。所有 edits 对**原评论正文**匹配（不增量）；`oldText` 必须恰好命中一次，重叠出现或命中区间重叠 ⇒ 拒绝；行尾空白是**唯一**宽容项（不做 NFKC / 引号 / 破折号映射），命中方式在 deltas[].matchedBy 里；原子：一次读 → 全或无 splice → 一次 POST",
				})
			),
			commentId: Type.Optional(
				Type.Number({
					description: "edit/delete: 评论 id（action=list 返回的 brief.id，不是工单号）",
				})
			),
			note: Type.Optional(
				Type.String({
					description: "edit: 修改原因（写进自动追加的更正评论；缺省记作“未提供”）",
				})
			),
			reason: Type.Optional(
				Type.String({
					description: `delete: 删除理由（非空且 >= ${lifecycleOps.MIN_DELETE_REASON} 字符，写进墓碑评论）。删除默认关闭，需服务端环境变量 ${lifecycleOps.DELETE_ENABLE_ENV}=1 显式开启`,
				})
			),
			project: projectScopeParam(),
			limit: Type.Optional(
				Type.Number({
					description: `list: 窗口大小（返回条数上限，默认 50，客户端上限 ${commentsOps.MAX_COMMENT_WINDOW}；超上限直接报错，绝不静默钳制）`,
					default: 50,
				})
			),
			offset: Type.Optional(
				Type.Number({
					description:
						"list: 0-based 窗口起点（作用在 order 排序之后，默认 0）；超出总数 ⇒ 返回空集而非从头重来",
				})
			),
			order: Type.Optional(
				StringEnum(["asc", "desc"], {
					description:
						'list: 评论顺序。"asc"(默认，最早在前，向后兼容) | "desc"(最新在前，直接读长命工单/地图的尾部裁决)',
				})
			),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：未知键（如把 `content` 写成 `body`）过去被静默忽略 ——
				// 调用"成功"返回 `{}`、零评论，模型据此以为已留痕。现在零 HTTP 即 VALIDATION。
				assertParamFace("onedev_comment", params);
				const cli = await makeClient(params.account, signal);
				if (params.action === "add") {
					if (!params.content) return "error: action=add requires content";
					const r = await commentsOps.addComment(cli, {
						ref: params.ref,
						content: params.content,
						defaultProject: params.project,
					});
					return JSON.stringify(r, null, 2);
				}
				if (params.action === "edit") {
					// 缺 content / edits 的结构化报错（+ 互斥、形状、长度前置）由 ops 层统一发，
					// 工具层不另发裸字符串 —— 否则调用方要 parse prose 才能分支。
					// `edits` 原样透传：ops 层负责参数宽容（数组 / 单对象 / JSON 字符串）。
					const r = await lifecycleOps.editComment(cli, {
						ref: params.ref,
						commentId: params.commentId as number,
						content: params.content,
						edits: params.edits,
						note: params.note,
						defaultProject: params.project,
					});
					return JSON.stringify(r, null, 2);
				}
				if (params.action === "delete") {
					const r = await lifecycleOps.deleteComment(cli, {
						ref: params.ref,
						commentId: params.commentId as number,
						reason: params.reason ?? "",
						defaultProject: params.project,
					});
					return JSON.stringify(r, null, 2);
				}
				const r = await commentsOps.listComments(cli, {
					ref: params.ref,
					limit: params.limit,
					offset: params.offset,
					order: params.order,
					defaultProject: params.project,
				});
				return JSON.stringify(r, null, 2);
			});
		},
	});
}
