/**
 * 工具注册：`onedev_context`（pi-onedev#45 从 `src/index.ts` 拆出）。
 * 一个工具一个文件——注册面（name/label/description/promptSnippet/parameters）与
 * execute 同处，便于对照宿主文档核对契约。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import * as contextOps from "../context.js";
import { StringEnum, accountParam } from "../tool-params.js";
import { makeClient, run } from "../tool-runtime.js";

export function registerContextTool(api: ExtensionAPI): void {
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
}
