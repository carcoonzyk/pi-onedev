/**
 * 账号解析的**唯一**入口（pi-onedev#175/#176）。
 *
 * 为什么单独成模块（不是留在 client-factory.ts 里）：
 *  - `client-factory` 的唯一职责是**造客户端**（`createClient`），而"当前是哪个账号"这件事
 *    有两个消费者：造客户端，和 doctor 的诊断面（它要账号名/配置路径/账号清单，但**不造
 *    客户端**）。把解析链也塞在工厂里，就会让 doctor 成为工厂的第二个导入者 —— 而
 *    `transport-defaults.guard` 用"工厂导入者恰好一个（tool-runtime 的 makeClient）"来钉
 *    「工具不得绕过 makeClient 自己造客户端」。那是一条**正确**的守卫，所以这里选择移动
 *    解析链，而不是放宽守卫。
 *
 * 解析链只有一份：loadConfig（拿**实际**配置路径，身份的一部分，决议 #167 §1）→
 * resolveAccount（显式 account > env 覆盖 > defaultAccount）→ describeAccount（无 token 描述）。
 */
import { loadConfig, resolveAccount } from "./config.js";
import { ENV_ACCOUNT_NAME } from "./config.js";
import { describeAccount } from "./protocol/account.js";
import type { AccountDescriptor, AccountSelectionKind } from "./protocol/messages.js";
import type { ResolvedAccount } from "./types.js";

export interface ClientTarget {
	account: ResolvedAccount;
	descriptor: AccountDescriptor;
	configPath: string;
	accounts: readonly string[];
	defaultAccount: string | null;
}

export function resolveClientTarget(accountParam: string | undefined): ClientTarget {
	// loadConfig 只为拿**实际配置路径**；resolveAccount 会再读一次同一份文件做形状校验
	// ——两次读都是 readFileSync，没有任何 mtime/尺寸缓存。
	const { summary } = loadConfig();
	const account = resolveAccount(accountParam, { configPath: summary.configPath });
	const descriptor = describeAccount(account, {
		configPath: summary.configPath,
		selection: selectionOf(accountParam, account),
	});
	return {
		account,
		descriptor,
		configPath: summary.configPath,
		accounts: summary.accounts,
		defaultAccount: summary.defaultAccount,
	};
}

/** 账号选择上下文（与 `resolveAccount` 的优先级同一口径：显式 > env > 默认）。 */
function selectionOf(
	accountParam: string | undefined,
	account: ResolvedAccount
): { kind: AccountSelectionKind; accountName: string } {
	if (account.name === ENV_ACCOUNT_NAME) return { kind: "env", accountName: ENV_ACCOUNT_NAME };
	if (accountParam !== undefined && accountParam !== ENV_ACCOUNT_NAME)
		return { kind: "explicit", accountName: accountParam };
	return { kind: "default", accountName: account.name };
}
