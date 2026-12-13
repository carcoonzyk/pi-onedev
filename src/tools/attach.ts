/**
 * 工具注册：`onedev_attach`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = attach（1 槽 = `attachment`）：二进制证据上传（octet-stream 原始字节，pi-onedev#64）。
 * **单动作叶不设 `action` 开关**。
 *
 * 独占成叶的理由（`#204` §3 的 24 槽表）：64MB 结构约束 + octet-stream `@Consumes` 是本仓
 * **唯一**上传面 —— 参数形状（本机文件路径而非远程抓取）、失败面（超限 / 类型 / 出站路径
 * 白名单 WIRE_HYGIENE）与任何资源查询都不共享。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as attachmentsOps from "../attachments.js";
import { assertParamFace } from "../runtime/param-face.js";
import { accountParam, projectScopeParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerAttachTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_attach",
		label: "OneDev Attach",
		description:
			"onedev_attach(...) — 上传二进制证据到 OneDev 工单附件（octet-stream 原始字节，上限 64MB），回可引用的相对 URL + markdown 片段。ref + attachmentPath 必填；attachmentName 可覆盖上传名（默认 basename；不得含 / \\\\ .. 与控制字符，否则零请求 VALIDATION）。本机文件路径直传，不做远程抓取。失败面：VALIDATION（超限 / 类型 / 名字非法）+ NOT_FOUND + WIRE_HYGIENE + UPSTREAM。",
		promptSnippet: "OneDev attachment: upload binary evidence (octet-stream, 64MB)",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			ref: Type.Optional(Type.String({ description: "工单引用（附件挂到该工单）" })),
			attachmentPath: Type.Optional(
				Type.String({ description: "attachment: 本机文件路径（本工具不做远程抓取；上限 64MB）" })
			),
			attachmentName: Type.Optional(
				Type.String({
					description: "attachment: 覆盖上传名（默认 basename；不得含 / \\\\ .. 与控制字符）",
				})
			),
			project: projectScopeParam(),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：必须排在 ref/attachmentPath 缺参判定之前 ——
				// 未知键是"调用方写错了键名"，比"少传了必填项"更靠前，且两者都零 HTTP。
				assertParamFace("onedev_attach", params);
				if (!params.ref) return "error: attachment requires ref";
				if (!params.attachmentPath) return "error: attachment requires attachmentPath";
				const cli = await makeClient(params.account, signal);
				return json(
					await attachmentsOps.uploadIssueAttachment(cli, {
						ref: params.ref,
						filePath: params.attachmentPath,
						name: params.attachmentName,
						defaultProject: params.project,
					})
				);
			});
		},
	});
}
