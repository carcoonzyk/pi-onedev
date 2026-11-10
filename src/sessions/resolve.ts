import { ENV_ACCOUNT_NAME, resolveAccount } from "../config.js";
/**
 * 会话准入：把 UDS 上的**无 token 描述**重新解析成**当前配置里的真实账号**（pi-onedev#173；
 * 决议 #167 §1/§2）。
 *
 * 四个纪律：
 *  1. **每次准入都重读配置文件内容**（`resolveAccount` 内部就是 readFileSync + JSON.parse，
 *     没有任何 mtime/尺寸缓存），配置坏了立刻响亮报错，旧缓存不得掩盖。
 *  2. 身份字段以**配置里的真值**为准，调用方的描述只用来定位（configPath + selection）：
 *     daemon 自己算出的描述才是新一代的描述。
 *  3. 凭证**永不**从描述里取：只从配置（token）或 vault 取。
 *  4. **env 账号必须证明同源**（轮 2 / P1-1）：env 的凭证住在**进程环境**里，daemon 拿
 *     自己的 `PI_ONEDEV_TOKEN` 解析就会静默把启动者的 token 交给后来任何一个 Pi 会话。
 *     所以 env 会话必须携带与自己环境算出的材料指纹，逐字相等才继续；缺失 → 不匹配 →
 *     一律 `DAEMON_ENV_MISMATCH`（零上游请求，不猜、不降级）。
 */
import { describeAccount, envMaterialFingerprint } from "../protocol/account.js";
import type { AccountDescriptor } from "../protocol/messages.js";
import { OneDevError } from "../runtime/error.js";
import { daemonEnvMismatchCause } from "../runtime/failure.js";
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
			? ENV_ACCOUNT_NAME
			: selection.kind === "explicit"
				? selection.accountName
				: undefined;
	const account = resolveAccount(accountParam, { configPath: requested.configPath, env });
	// 🔴 env 同源校验必须发生在**任何凭证解析/上游请求之前**（否则就成了"先用错 token 再说"）。
	if (selection.kind === "env") assertSameEnv(requested, account);
	const descriptor = describeAccount(account, {
		configPath: requested.configPath,
		selection: { kind: selection.kind, accountName: selection.accountName },
	});
	return { account, descriptor };
}

/**
 * env 会话与 daemon 启动环境的同源判定（唯一判据）。
 *
 * 三条拒绝理由分开命名（诊断可读），但**都不回显**材料指纹、token、server 或 login：
 * 错误会经 wire 回到调用方，而调用方可能把它贴进工单。
 *
 * `expected === null` 的形态：这个 daemon 启动时**没有** `PI_ONEDEV_TOKEN`，于是
 * `resolveAccount("env")` 回落到了配置里的默认账号——那不是 env 会话的身份，不能冒充。
 */
function assertSameEnv(requested: AccountDescriptor, account: ResolvedAccount): void {
	const expected = account.name === ENV_ACCOUNT_NAME ? envMaterialFingerprint(account) : null;
	const provided = requested.envMaterial ?? null;
	if (expected !== null && provided === expected) return;
	const detail =
		provided === null
			? "the request carried no env material fingerprint, so this daemon cannot prove the session uses the same environment"
			: expected === null
				? "this daemon was not started with a PI_ONEDEV_TOKEN environment account"
				: "the session was built from a different env token/server/login than this daemon's startup environment";
	throw new OneDevError(
		`pi-onedev: refusing to serve an env account from this daemon: ${detail}. No upstream request was made (the daemon will not substitute its own PI_ONEDEV_TOKEN for the caller's).`,
		undefined,
		false,
		{
			code: "UPSTREAM",
			hint: "改用具名账号（配置文件里的 accounts.<name>），或让 daemon 退出后用**同一个** env 重启（PI_ONEDEV_TOKEN / PI_ONEDEV_SERVER 必须与调用方一致）",
			cause: daemonEnvMismatchCause(`env account is not same-origin: ${detail}`),
		}
	);
}
