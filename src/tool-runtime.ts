/**
 * 工具执行的**横切运行时**（pi-onedev#45 从 929 行的 `src/index.ts` 拆出）。
 *
 * 三件事，全部与"具体哪个工具"无关：
 * 1. `makeClient` —— 凭据解析链（显式 account > PI_ONEDEV_TOKEN env > defaultAccount；
 *    账号内 token 优先于 vaultKey，vaultKey 经 pi-vault-rust 现取即用、不落盘）。
 *    基准实现见 config.ts / vault.ts，本函数是它们的接线点。
 * 2. `run` —— 把任何 throw 统一转成 vNext 结构化错误信封 `{status,code,message,hint?}`
 *    （裸字符串会让调用方去 parse prose 才能分支）。
 * 3. `stateConfig` —— 读 closedStates/reopenState（默认值 + 校验在 readStateConfig）。
 *    只在账号解析成功之后调用，故此处 config 必然可读。
 *
 * 参数 schema 的横切工厂在 ./tool-params.ts；各工具实现在 ./tools/*.ts。
 */

import { DirectOneDevClient } from "./client.js";
import type { OneDevClient } from "./client.js";
import { type StateConfig, loadConfig, readStateConfig, resolveAccount } from "./config.js";
import { errorEnvelope } from "./errors.js";
import { resolveCredential } from "./vault.js";

/** AgentToolResult-shaped text result (SDK requires `details` present). */
export interface TextResult {
	content: [{ type: "text"; text: string }];
	details: unknown;
}

function toolResult(text: string, details?: unknown): TextResult {
	return { content: [{ type: "text", text }], details: details ?? undefined };
}

export async function makeClient(account: string | undefined): Promise<OneDevClient> {
	let acc = resolveAccount(account);
	if (acc.vaultKey && !acc.token) {
		const secret = await resolveCredential(acc);
		acc = { ...acc, token: secret };
	}
	return new DirectOneDevClient(acc);
}

/** Run an op and convert any throw into the structured vNext error envelope. */
export async function run(fn: () => Promise<string>): Promise<TextResult> {
	try {
		return toolResult(await fn());
	} catch (err) {
		// F (vNext): unified structured exit — {status:"error", code, message, hint?}
		// instead of a bare string, so callers branch on code without parsing prose.
		return toolResult(JSON.stringify(errorEnvelope(err), null, 2));
	}
}

/**
 * F (vNext): read closedStates/reopenState/**states 别名表** from the active config
 * (defaults applied + validated in readStateConfig). Called AFTER account resolution
 * succeeded, so a readable config is guaranteed.
 */
export function stateConfig(): StateConfig {
	const { config } = loadConfig();
	return readStateConfig(config);
}
