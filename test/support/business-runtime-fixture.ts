/**
 * 业务运行环境夹具（pi-onedev#175 轮 3；决议 #165 §4 / 地图裁决 comment 9263）。
 *
 * ---------------------------------------------------------------------------
 * 它解决什么问题
 * ---------------------------------------------------------------------------
 * 轮 1/2 的做法是给全部既有业务用例钉 `PI_ONEDEV_TRANSPORT="direct"`，再用一套
 * 「远程路径矩阵」替代 UDS 业务回归。那是**第二套业务断言**——已批准的 #165 §4 明确
 * 排除它。轮 3 恢复决议口径：业务用例本身就跑在**真实 UDS**上，矩阵退回薄探针。
 *
 * 于是本文件提供的最小作用是：把「临时 0600 配置 + 真实 JIT daemon/UDS + 环境作用域 +
 * 确定性清理」收进一处，让既有断言**一行都不用改写**（`fn(cli)` 里的 cli 从
 * DirectOneDevClient 变成 UdsOneDevClient，业务函数签名不动）。
 *
 * ---------------------------------------------------------------------------
 * 三条纪律（对应 reviewer 与地图裁决的硬要求）
 * ---------------------------------------------------------------------------
 *  1. **每文件一个 sandbox，同文件复用 daemon**：sandbox 是本模块的惰性单例；vitest 默认
 *     fork 隔离下每个测试文件是独立模块图 ⇒ 天然 per-file。每次 `installBusinessEnv()` 写
 *     一份**新的** 0600 配置（服务不同假上游）——账号 scope 随 configPath 换代，daemon 不重启。
 *  2. **清理次序 client → daemon → 假上游**：client 自己关（`withUdsClient`），daemon 与
 *     sandbox 由 `test/setup.ts` 的 afterAll 调 `disposeBusinessRuntime()` 收掉，假上游由各
 *     用例自己的 finally 收掉。反过来的话 daemon 出站池会握着 keep-alive，白等数秒。
 *  3. **不 mock 传输**：`makeClient()` 是生产唯一入口，默认 UDS；本夹具不提供任何旁路。
 *     显式 Direct 只保留给传输适配器/差分守卫，清单在 `test/setup.ts` 与
 *     `test/guards/business-uds-transport.guard.test.ts` 里逐个点名。
 */
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { vi } from "vitest";

import type { OneDevClientContract } from "../../src/runtime/contract.js";
import { type Sandbox, cleanupSandbox, makeSandbox } from "./daemon-harness.js";

/** 低熵占位凭证：只为让假上游看到 Authorization（gitleaks generic-api-key 不误报）。 */
const BUSINESS_TOKEN = "mock-token-abcdef123456";

export interface BusinessAccountOptions {
	/** 假 OneDev 上游 base（写进 0600 配置的 server 字段）。 */
	server: string;
	/** 具名账号（默认 "work"，同时作为 defaultAccount）。 */
	account?: string;
	/** 覆盖占位凭证（redaction 类用例需要自己的值）。 */
	token?: string;
	/** vaultKey 账号（凭证由 daemon 侧经 PI_VAULT_BIN 解析；零-op 用例也用它）。 */
	vaultKey?: string;
	/** 额外 daemon/进程环境（例如 PI_VAULT_BIN）。 */
	extraEnv?: Record<string, string>;
	/**
	 * 额外配置项（closedStates / reopenState / states 别名…）。
	 * defaultAccount 与 accounts 由夹具按真实假上游覆盖：用例只提供业务配置面。
	 */
	config?: Record<string, unknown>;
}

let sandbox: Sandbox | null = null;
let configSeq = 0;
/** 本文件建过的客户端：收尾时统一关（socket 先于 daemon 收，顺序与生产一致）。 */
const clients = new Set<OneDevClientContract>();

/** 本文件共享的 sandbox（socket / lock / state / 配置都落在这里）。 */
function runtimeSandbox(): Sandbox {
	sandbox ??= makeSandbox("w5-business-");
	return sandbox;
}

/** 本文件 daemon 的 socket 路径（断言「UDS 真的建过连」用）。 */
export function businessSocketPath(): string {
	return runtimeSandbox().socketPath;
}

/**
 * 写一份 0600 账号配置，并把进程环境指过去。
 *
 * 关键点：`PI_ONEDEV_TOKEN` 被显式清空 ⇒ `makeClient()` 走**具名账号**（配置文件里的
 * server/token），而不是 env 合成账号。env 账号的凭证住在进程环境里，daemon 若用自己
 * 的启动环境解析就会把启动者的 token 交给后来者（决议 #167 的 `DAEMON_ENV_MISMATCH`
 * 拒绝面），因此业务夹具一律用具名账号——这也是生产上最常见的那条路。
 */
export function installBusinessEnv(opts: BusinessAccountOptions): string {
	const box = runtimeSandbox();
	configSeq += 1;
	const account = opts.account ?? "work";
	const configPath = path.join(box.dir, `config-${String(configSeq)}.json`);
	const credential =
		opts.vaultKey === undefined
			? { token: opts.token ?? BUSINESS_TOKEN }
			: { vaultKey: opts.vaultKey };
	writeFileSync(
		configPath,
		JSON.stringify({
			...(opts.config ?? {}),
			defaultAccount: account,
			accounts: { [account]: { server: opts.server, ...credential } },
		}),
		{ mode: 0o600 }
	);
	chmodSync(configPath, 0o600);
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", box.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
	vi.stubEnv("PI_ONEDEV_SERVER", "");
	// 轮 6：传输没有 env 旋钮（工厂恒 UDS），故这里也不再 stub PI_ONEDEV_TRANSPORT。
	vi.stubEnv("PI_ONEDEV_DAEMON_LOG", box.logPath);
	for (const [key, value] of Object.entries(opts.extraEnv ?? {})) vi.stubEnv(key, value);
	return configPath;
}

/** 关掉任何一版客户端（UDS 是 close()，Direct 是 dispose()；两者都在契约之外）。幂等。 */
export function closeBusinessClient(cli: OneDevClientContract): void {
	if (!clients.delete(cli)) return;
	const closable = cli as unknown as { close?: () => void; dispose?: () => void };
	if (typeof closable.close === "function") closable.close();
	else closable.dispose?.();
}

/**
 * 生产入口 `makeClient()`（**dist** 图，没有任何旁路）。
 *
 * 🔴 为什么是 dist 而不是 src：业务用例绝大多数 `await import("../dist/xxx.js")`（它们验的是
 * 构建产物，也是 Pi 真正加载的那份）。client 与业务模块必须来自**同一个模块图**，否则
 * `err instanceof OneDevError` 这类判据会跨图失效（src 的 OneDevError ≠ dist 的 OneDevError），
 * 于是"404 ⇒ 当作未命中"会退化成"404 直接上抛"——ref-resolution 的实测反例就是这么来的。
 *
 * 动态 import：setup.ts 只引本文件收尾函数，不该因为夹具就强制加载 dist。
 */
async function productionMakeClient(account: string | undefined): Promise<OneDevClientContract> {
	const mod = (await import("../../dist/tool-runtime.js")) as {
		makeClient: (account: string | undefined) => Promise<OneDevClientContract>;
	};
	return mod.makeClient(account);
}

/**
 * 正向断言（pi-onedev#175 轮 8）：业务夹具交付的客户端**必须**是真 UDS。
 *
 * 为什么判据住在这里而不是散在 39 个业务文件里：业务回归唯一的取客户端入口就是本夹具
 * （`withUdsClient` / `startBusinessClient`，四条 `fake-*-server` 也经它建 cli），
 * 于是一条断言覆盖全部受管业务文件，且**不依赖任何拼写**：
 *  - `instanceof` 比对的是 `dist/uds/client.js` 与 `dist/tool-runtime.js` 同一模块图里的类
 *    （业务用例验的就是 Pi 真正加载的那份产物）；
 *  - socket 文件必须真的存在 —— 证明 daemon 被 JIT 拉起、UDS 建连发生过，而不是"拿了个
 *    形似的对象"。
 *
 * 这条断言是**行为**判据，两个方向分别由不同的证据钉住：
 *  - **它在拦**（写者把工厂/夹具改成交付 Direct）⇒ 业务文件红在点名行（r8 M4 实测）；
 *  - **它在场**（这条接线本身有没有被删掉）⇒ 守卫的注入用例判别（r9：删掉下面那行
 *    `await assertUdsBusinessClient(cli)`，`test/guards/business-uds-transport.guard.test.ts`
 *    的"夹具交付即断言"用例立刻红 —— r8 时这里 20/20 全绿，正是 P1-1）。
 */
export async function assertUdsBusinessClient(
	cli: OneDevClientContract,
	/** socket 路径的来源（默认 = 本文件 sandbox 的 socket，也是 `installBusinessEnv` 写进 env 的那条）。 */
	socketPath: string = businessSocketPath()
): Promise<void> {
	const mod = (await import("../../dist/uds/client.js")) as {
		UdsOneDevClient: new (...args: never[]) => object;
	};
	if (!(cli instanceof mod.UdsOneDevClient)) {
		throw new Error(
			`业务夹具交付的客户端不是 UdsOneDevClient（实际 ${cli.constructor?.name ?? "<未知>"}）：业务回归必须跑在真 UDS 上（决议 #165 §4）——传输没有旁路，Direct 只能在传输适配器/差分用例里显式构造。`
		);
	}
	if (!existsSync(socketPath)) {
		throw new Error(`业务夹具没有真的建过 UDS 连接：${socketPath} 不存在（daemon 没被拉起？）`);
	}
}

/** 客户端工厂（默认真生产入口 `makeClient()`；只为让守卫能证明"交付前自证"是承重的）。 */
export type BusinessClientFactory = (account: string | undefined) => Promise<OneDevClientContract>;

/**
 * 建一个**默认传输**（= UDS）的客户端：生产入口 `makeClient()`，没有任何旁路。
 *
 * `make` 是**测试注入点**（r9，r8 判词 P1-1）：r8 的"交付前自证"这条接线本身没有任何用例能
 * 判别 —— reviewer 把下面那行 `await assertUdsBusinessClient(cli)` 删掉，claim + 两个守卫
 * 20/20 全绿。于是守卫可以注入一个**非 Uds** 客户端，断言夹具在 `clients.add` 之前就指名拒绝；
 * 把那行删掉，注入的假客户端会被当成业务客户端交付，那条用例立刻红。
 */
export async function startBusinessClient(
	opts: BusinessAccountOptions,
	make: BusinessClientFactory = productionMakeClient
): Promise<OneDevClientContract> {
	installBusinessEnv(opts);
	const cli = await make(undefined);
	// 🔴 正向断言（轮 8 建，轮 9 补判别用例）：交付前自证这是 UdsOneDevClient 且 socket 真的在。
	await assertUdsBusinessClient(cli);
	clients.add(cli);
	return cli;
}

/** 客户端作用域：fn 结束即关客户端（daemon 留给同文件后续用例复用）。 */
export async function withUdsClient<T>(
	opts: BusinessAccountOptions,
	fn: (cli: OneDevClientContract) => Promise<T>
): Promise<T> {
	const cli = await startBusinessClient(opts);
	try {
		return await fn(cli);
	} finally {
		closeBusinessClient(cli);
	}
}

/**
 * 收掉假上游 HTTP 服务。
 *
 * 🔴 必须先 `closeAllConnections()`：daemon 的出站池会握着 keep-alive 连接，直接
 * `server.close()` 要等它空闲超时（实测 +4s/用例，纯 teardown 开销）。
 */
export async function stopServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** 文件级收尾：daemon（所有权锁里的 pid）→ sandbox 目录。幂等。 */
export async function disposeBusinessRuntime(): Promise<void> {
	for (const cli of [...clients]) closeBusinessClient(cli);
	const box = sandbox;
	sandbox = null;
	configSeq = 0;
	if (box !== null) cleanupSandbox(box);
}
