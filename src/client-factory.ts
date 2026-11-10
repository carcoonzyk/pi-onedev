/**
 * 客户端工厂：**唯一**的传输构造点（pi-onedev#175；决议 #165）。
 *
 * 只做一件事：把一个**无 token** 的规范化账号描述交给 W3 的 JIT daemon，返回
 * `UdsOneDevClient`。凭证只在 daemon 侧解析，Pi 进程在这条路径上不碰 vault。
 *
 * 三条硬纪律：
 *  1. **没有传输开关**（轮 6）：`PI_ONEDEV_TRANSPORT` 这个旋钮已被删除 —— 本文件恒返回 UDS。
 *     于是"业务用例不得把传输钉成 direct"不再靠静态分析去追等价写法（别名 / 动态 env /
 *     动态 import 每堵一种就开另一种，r1–r5 四连逃逸），而是**没有旋钮可拧**：Direct 只能由
 *     显式 `new DirectOneDevClient(...)` 构造（差分/适配器/故障注入）。那条路径由**运行时**
 *     守卫把守：构造函数记账（`runtime/direct-construction-census.ts`，只记次数、不认身份）+
 *     `test/setup.ts` 的 afterEach 结算，范围是受管业务清单 `BUSINESS_UDS_FILES`
 *     （轮 8 收窄：清单内的业务回归构造一次就红，清单外的适配器/故障注入/进程内 store 用例
 *     不在范围内 ⇒ 不需要任何豁免机制）。判据是"谁真的构造了"，不是"源码里怎么写"，
 *     所以别名/命名空间/动态 import 都逃不掉。
 *  2. **禁止静默回退**：daemon 不可达/不兼容/本地不安全一律向上抛结构化 `DAEMON_*`。
 *     本文件没有任何 `catch` —— 没有可回退的路径，也就没有可被悄悄打开的回退开关。
 *  3. **UDS 路径不解析凭证**：这里只构造无 token 的账号描述；vault 只由 daemon 会话调用
 *     （决议 #167）。
 */
import type { OneDevClient } from "./client.js";
import { ENV_ACCOUNT_NAME, loadConfig, resolveAccount } from "./config.js";
import { ensureDaemon } from "./daemon/ensure.js";
import { resolveDaemonPaths } from "./daemon/paths.js";
import { describeAccount } from "./protocol/account.js";
import type { AccountSelectionKind } from "./protocol/messages.js";
import type { ResolvedAccount } from "./types.js";
import { UdsOneDevClient } from "./uds/client.js";

/** 工厂恒为 UDS：JIT daemon（ensureDaemon）+ 无 token 账号描述；不 catch，故障向上抛。 */
export async function createClient(accountParam: string | undefined): Promise<OneDevClient> {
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
