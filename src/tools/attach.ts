/**
 * 工具注册：`onedev_attach`（pi-onedev#214 —— `onedev_act` 五面拆出之一）。
 *
 * 叶 = attach（1 槽 = `attachment`）：工单附件面二件事之一 ——
 *   1. 上传：二进制证据（octet-stream 原始字节，pi-onedev#64）
 *   2. 回取（pi-onedev#192 移植）：清单（只扫 markdown 引用）+ 落盘下载
 * **单动作叶不设 `action` 开关**：子形状由取值表达（同 `onedev_build`）——
 *   - `{ref}` ⇒ list（扫正文 + 评论里的 `/~downloads/` 引用）
 *   - `{ref, attachmentPath, attachmentName?}` ⇒ upload
 *   - `{attachmentUrl, outputPath, overwrite?}` ⇒ download（daemon/Direct 共用落盘链）
 * 混用 upload / download 键 ⇒ 零 HTTP VALIDATION。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as attachmentsOps from "../attachments.js";
import { OneDevError } from "../runtime/error.js";
import { assertParamFace } from "../runtime/param-face.js";
import { accountParam, projectScopeParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

export function registerAttachTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_attach",
		label: "OneDev Attach",
		description:
			"onedev_attach(...) — 工单附件：上传证据、回取清单、下载落盘。子形状由取值表达（无 action 开关）：{ref} 扫正文/评论里的 /~downloads/ 引用（coverage 显式标 markdown-referenced）；{ref, attachmentPath, attachmentName?} 上传 octet-stream 原始字节（上限 64MB，回相对 URL+markdown）；{attachmentUrl, outputPath, overwrite?} 落盘（同源白名单+64MiB 限流+sha256）。upload 键与 download 键混用 ⇒ 零请求 VALIDATION。失败面：VALIDATION（超限 / 类型 / 名字非法 / 路径白名单）+ NOT_FOUND + WIRE_HYGIENE + UPSTREAM。",
		promptSnippet: "OneDev attachment: upload / list / download evidence",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			ref: Type.Optional(
				Type.String({ description: "工单引用（list / upload 必填：附件挂在或扫自该工单）" })
			),
			attachmentPath: Type.Optional(
				Type.String({ description: "upload: 本机文件路径（本工具不做远程抓取；上限 64MB）" })
			),
			attachmentName: Type.Optional(
				Type.String({
					description: "upload: 覆盖上传名（默认 basename；不得含 / \\\\ .. 与控制字符）",
				})
			),
			attachmentUrl: Type.Optional(
				Type.String({
					description:
						"download: 站点路径 /~downloads/projects/<id>/attachments/<group>/<name> 或同源绝对 URL（剥 query；list 的 url 字段可直接用）",
				})
			),
			outputPath: Type.Optional(
				Type.String({
					description:
						"download: 落盘文件路径（父目录须已存在；默认不覆盖，overwrite:true 才覆盖）",
				})
			),
			overwrite: Type.Optional(
				Type.Boolean({ description: "download: 覆盖已存在的 outputPath（默认 false）" })
			),
			project: projectScopeParam(),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：必须排在缺参/子形状判定之前 ——
				// 未知键是"调用方写错了键名"，比"少传了必填项"更靠前，且两者都零 HTTP。
				assertParamFace("onedev_attach", params);
				const hasDownload =
					params.attachmentUrl !== undefined ||
					params.outputPath !== undefined ||
					params.overwrite !== undefined;
				const hasUpload =
					params.attachmentPath !== undefined || params.attachmentName !== undefined;
				if (hasDownload && hasUpload) {
					throw validation(
						"upload 键（attachmentPath/attachmentName）与 download 键（attachmentUrl/outputPath/overwrite）不能混用",
						"upload: {ref, attachmentPath}；download: {attachmentUrl, outputPath}；list: {ref}"
					);
				}
				if (hasDownload) {
					if (!params.attachmentUrl)
						throw validation(
							"download requires attachmentUrl",
							"list 的 url 字段或 /~downloads/... 路径"
						);
					if (!params.outputPath)
						throw validation("download requires outputPath", "给一个完整的落盘文件路径");
					const cli = await makeClient(params.account, signal);
					return json(
						await attachmentsOps.downloadIssueAttachment(cli, {
							attachmentUrl: params.attachmentUrl,
							outputPath: params.outputPath,
							overwrite: params.overwrite,
						})
					);
				}
				if (!params.ref)
					throw validation("attachment requires ref", "upload/list 需要 ref（例如 demo/proj#12）");
				const cli = await makeClient(params.account, signal);
				if (!hasUpload) {
					return json(
						await attachmentsOps.listIssueAttachments(cli, {
							ref: params.ref,
							defaultProject: params.project,
						})
					);
				}
				if (!params.attachmentPath)
					throw validation("upload requires attachmentPath", "attachmentName 不能单独使用");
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
