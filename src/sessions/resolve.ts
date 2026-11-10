import { resolveAccount } from "../config.js";
/**
 * 会话准入：把 UDS 上的**无 token 描述**重新解析成**当前配置里的真实账号**（pi-onedev#173；
 * 决议 #167 §1/§2）。
 *
 * 三个纪律：
 *  1. **每次准入都重读配置文件内容**（`resolveAccount` 内部就是 readFileSync + JSON.parse，
 *     没有任何 mtime/尺寸缓存），配置坏了立刻响亮报错，旧缓存不得掩盖。
 *  2. 身份字段以**配置里的真值**为准，调用方的描述只用来定位（configPath + selection）：
 *     daemon 自己算出的描述才是新一代的描述。
 *  3. 凭证**永不**从描述里取：只从配置（token）或 vault 取。
 */
import { describeAccount } from "../protocol/account.js";
import type { AccountDescriptor } from "../protocol/messages.js";
import type { ResolvedAccount } from "../types.js";

export interface ResolvedDescriptor {
	account: ResolvedAccount;
	descriptor: AccountDescriptor;
}

export function resolveDescriptor(
	requested: AccountDescriptor,
	env: NodeJS.ProcessEnv
): ResolvedDescriptor {
	const selection = requested.selection;
	const accountParam =
		selection.kind === "env"
			? "env"
			: selection.kind === "explicit"
				? selection.accountName
				: undefined;
	const account = resolveAccount(accountParam, { configPath: requested.configPath, env });
	const descriptor = describeAccount(account, {
		configPath: requested.configPath,
		selection: { kind: selection.kind, accountName: selection.accountName },
	});
	return { account, descriptor };
}
