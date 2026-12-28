/**
 * 工具注册：`onedev_settings`（pi-onedev#267，第 10 叶）。
 *
 * 分支保护读-改-写：GET/POST `/projects/{projectId}/setting`（整包覆盖），只 splice 目标
 * pattern 的 `jobNames` 与 `requireStrictBuilds`，其余字段原样回传。单动作叶（无 action
 * 开关，子形状由 dryRun/confirm/snapshot 取值表达）；三层闸门与业务逻辑在 `../settings.js`。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { assertParamFace } from "../runtime/param-face.js";
import {
	normalizeSettingsParams,
	resolveSettingsGate,
	settingsApply,
	settingsDryRun,
} from "../settings.js";
import { accountParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run } from "../tool-runtime.js";

function json(payload: unknown): string {
	return JSON.stringify(payload, null, 2);
}

export function registerSettingsTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_settings",
		label: "OneDev Settings",
		description:
			"onedev_settings(...) — 分支保护读-改-写：读取项目 setting 并只 splice 目标 pattern 的 jobNames 与 requireStrictBuilds，其余字段原样回传。三层闸门：dryRun:true（默认，只读计划并返回 snapshot 指纹）→ dryRun:false 且 confirm 精确匹配 project:branch → 环境门控 PI_ONEDEV_ALLOW_SETTINGS_WRITE=1（默认关闭）；apply 必须带 dryRun 快照，快照不一致或写后回读不一致 ⇒ CONFLICT 且零覆盖；400 透传 validator 属性路径，403 ⇒ AUTH，404 ⇒ NOT_FOUND。",
		promptSnippet: "OneDev branch protection settings: dry-run plan, confirmed write",
		exposure: "deferred",
		parameters: Type.Object({
			project: Type.String({ description: "项目完整扁平路径或数字 projectId" }),
			branch: Type.String({
				description: "目标分支保护 pattern（与 branchProtections[].branches 内的精确 token 匹配）",
			}),
			jobNames: Type.Optional(
				Type.Array(Type.String(), {
					description: "必跑构建 job 名列表（空数组表示清空）；与 requireStrictBuilds 至少给一个",
				})
			),
			requireStrictBuilds: Type.Optional(
				Type.Boolean({ description: "是否要求严格 PR 构建（requireStrictBuilds）" })
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description: "默认 true（只读计划，零写入）；false 需 confirm + snapshot + 环境门控",
					default: true,
				})
			),
			confirm: Type.Optional(
				Type.String({ description: "写入确认串：精确匹配 project:branch（如 demo/proj:main）" })
			),
			snapshot: Type.Optional(
				Type.String({ description: "dryRun:true 返回的 setting 快照指纹（apply 防并发必填）" })
			),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				assertParamFace("onedev_settings", params);
				const request = normalizeSettingsParams(params);
				const gate = resolveSettingsGate(request);
				const cli = await makeClient(params.account, signal);
				if (gate.dryRun) {
					return json(await settingsDryRun(cli, request));
				}
				return json(await settingsApply(cli, request));
			});
		},
	});
}
