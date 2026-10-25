/**
 * 工具注册：`onedev_comment`（Tier-1 记忆留痕中枢）。
 * 支持 add / list，用于将重大架构决议 (ADR)、反转铁证与门禁测试证据沉淀至工单评论。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as commentsOps from "../comments.js";
import { StringEnum, accountParam, projectScopeParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerCommentTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_comment",
		label: "OneDev Comment",
		description:
			"onedev_comment(action[, ...]) — OneDev 工单留痕中枢。action: add | list。触发场景：动手前立项、重大架构决策（ADR）、排障反转铁证与测试门禁证据沉淀。未沉淀至工单评论的技术推演生命周期为 0。",
		promptSnippet: "OneDev issue comment & evidence anchor",
		parameters: Type.Object({
			action: StringEnum(["add", "list"], { description: "Comments action: add | list" }),
			ref: Type.String({ description: '工单引用: "projectPath#12" 或结合 project 的 "#12"' }),
			content: Type.Optional(Type.String({ description: "add: 评论正文 (markdown 格式)" })),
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
		async execute(_id, params) {
			return run(async () => {
				const cli = await makeClient(params.account);
				if (params.action === "add") {
					if (!params.content) return "error: action=add requires content";
					const r = await commentsOps.addComment(cli, {
						ref: params.ref,
						content: params.content,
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
