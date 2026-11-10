/**
 * 客户端工厂：**唯一**的传输构造点（pi-onedev#175；决议 #165）。
 *
 * 默认 = `UdsOneDevClient`（经 W3 的 JIT `ensureDaemon` 建连、凭证只在 daemon 侧解析）；
 * `PI_ONEDEV_TRANSPORT=direct` 是**显式**的开发/回退开关（Direct 承接 W1 的既有行为）。
 *
 * 三条硬纪律：
 *  1. **禁止静默回退**：daemon 不可达/不兼容/本地不安全一律向上抛结构化 `DAEMON_*`。
 *     本文件没有任何 `catch` —— 没有可回退的路径，也就没有可被悄悄打开的回退开关。
 *     （守卫：`test/guards/transport-defaults.guard.test.ts` 的行为判据 + census。）
 *  2. **UDS 路径不解析凭证**：vault 只在两处被调用——Direct 分支（Pi 侧，旧行为）与
 *     daemon 会话（决议 #167）。Pi 侧的 UDS 分支只构造**无 token**的规范化账号描述。
 *  3. **未知 transport 取值响亮失败**：拼错的 `PI_ONEDEV_TRANSPORT=dial-up` 不得静默
 *     当 uds 用（"读起来不生效"是最贵的一类配置错误）。
 */
import { DirectOneDevClient } from "./client.js";
import type { OneDevClient } from "./client.js";
import { ENV_ACCOUNT_NAME, loadConfig, resolveAccount } from "./config.js";
import { ensureDaemon } from "./daemon/ensure.js";
import { resolveDaemonPaths } from "./daemon/paths.js";
import { describeAccount } from "./protocol/account.js";
import { protocolError } from "./protocol/errors.js";
import type { AccountSelectionKind } from "./protocol/messages.js";
import type { ResolvedAccount } from "./types.js";
import { UdsOneDevClient } from "./uds/client.js";
import { resolveCredential } from "./vault.js";

export type TransportKind = "uds" | "direct";

export function transportKind(env: NodeJS.ProcessEnv = process.env): TransportKind {
	const raw = env.PI_ONEDEV_TRANSPORT?.trim().toLowerCase();
	if (raw === undefined || raw === "" || raw === "uds") return "uds";
	if (raw === "direct") return "direct";
	throw protocolError(
		"CONFIG_INVALID",
		`pi-onedev: PI_ONEDEV_TRANSPORT must be "uds" (default) or "direct" (explicit dev fallback), got "${raw}"`,
		{ hint: "不传该变量即走 UDS；仅在明确要绕过 daemon 的开发/回退场景才设 direct" }
	);
}

export async function createClient(account: string | undefined): Promise<OneDevClient> {
	if (transportKind() === "direct") return directClient(account);
	return udsClient(account);
}

/** 显式直连（旧的 Pi 进程内路径；凭证按 W1 的链在此解析）。 */
async function directClient(accountParam: string | undefined): Promise<OneDevClient> {
	let account = resolveAccount(accountParam);
	if (account.vaultKey && !account.token) {
		const secret = await resolveCredential(account);
		account = { ...account, token: secret };
	}
	return new DirectOneDevClient(account);
}

/** 默认 UDS：账号描述（无 token）+ JIT daemon；不 catch，任何 daemon 故障都向上抛。 */
async function udsClient(accountParam: string | undefined): Promise<OneDevClient> {
	// loadConfig 只为拿**实际配置路径**（身份的一部分：决议 #167 §1）。resolveAccount 会再读一次
	// 同一份文件做形状校验——两次读都是 readFileSync，没有任何 mtime/尺寸缓存。
	const { summary } = loadConfig();
	const account = resolveAccount(accountParam, { configPath: summary.configPath });
	const descriptor = describeAccount(account, {
		configPath: summary.configPath,
		selection: selectionOf(accountParam, account),
	});
	const paths = resolveDaemonPaths();
	await ensureDaemon({ socketPath: paths.socketPath });
	return new UdsOneDevClient({ socketPath: paths.socketPath, account: descriptor });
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
