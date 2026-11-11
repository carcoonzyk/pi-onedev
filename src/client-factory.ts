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
 *     `test/setup.ts` 的 afterEach 结算，范围是受管业务清单 `BUSINESS_UDS_FILES`。
 *  2. **禁止静默回退**：daemon 不可达/不兼容/本地不安全一律向上抛结构化 `DAEMON_*`。
 *     本文件没有任何 `catch` —— 没有可回退的路径，也就没有可被悄悄打开的回退开关。
 *  3. **UDS 路径不解析凭证**：这里只构造无 token 的账号描述；vault 只由 daemon 会话调用
 *     （决议 #167）。账号解析链本身在 `account-target.ts`（doctor 也消费同一份，见 #176）。
 */
import { resolveClientTarget } from "./account-target.js";
import type { OneDevClient } from "./client.js";
import { ensureDaemon } from "./daemon/ensure.js";
import { resolveDaemonPaths } from "./daemon/paths.js";
import { UdsOneDevClient } from "./uds/client.js";
import { registerLiveClient } from "./uds/live-clients.js";

/** 工厂恒为 UDS：JIT daemon（ensureDaemon）+ 无 token 账号描述；不 catch，故障向上抛。 */
export async function createClient(accountParam: string | undefined): Promise<OneDevClient> {
	const target = resolveClientTarget(accountParam);
	const paths = resolveDaemonPaths();
	await ensureDaemon({ socketPath: paths.socketPath });
	const client = new UdsOneDevClient({ socketPath: paths.socketPath, account: target.descriptor });
	// 🔴 pi-onedev#180：这是唯一的客户端构造点，也是唯一需要登记的地方 —— 宿主在
	// `agent_settled` / `session_shutdown` 时经注册表把它们统一 close()。不登记 ⇒ 工具用完的
	// 连接永远活着（脚本模式吊死事件循环；交互模式每次调用漏一条连接）。
	registerLiveClient(client);
	return client;
}
