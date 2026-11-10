/**
 * 每代 scoped 连接池（pi-onedev#174；裁决 A + 决议 #168 §3/§4）。
 *
 * ---------------------------------------------------------------------------
 * 为什么是「每代一份、显式 dispatcher」
 * ---------------------------------------------------------------------------
 * 架构裁决 A（pi-onedev#174 评论）否决了"只做应用层限流"与"自建 node:http 代理"：
 * 连接复用的可证明口径必须是 **undici 的真实 agent**，而 agent 只能**按代持有**——
 * 代际失效（配置/凭证/env 变化）时旧代排空后 `close()`，新代拿新 agent。于是：
 *   - `connections:16` 是 undici 的连接池上限（实测 64 并发 ⇒ 恰 16 条 TCP）；
 *   - 应用层另有 `maxActive:64` + 有界队列：超过 16 并发的多余请求在 undici 内部排队，
 *     而超过 64 的**在进入 undici 之前**就被挡下（RUNTIME_BUSY），两层各司其职；
 *   - **绝不** `setGlobalDispatcher` / `install`：宿主 Pi 的全局 dispatcher 与
 *     `globalThis.fetch` 在池创建前后必须逐字节相同（守卫 `pool-wiring.guard`）。
 *
 * 🔴 `pipelining` 固定 1 且不可配：undici 的 `pipelining:0` 会**关闭 keep-alive**，
 * 实测 128 个请求变成 128 条 TCP（1 会复用成 16 条）。把它做成可配等于给每个部署一个
 * "把连接池变成废物"的开关；裁决 A 明确「pipelining:1 保留 keep-alive，勿写 0」。
 *
 * ---------------------------------------------------------------------------
 * 真实建连为什么可信
 * ---------------------------------------------------------------------------
 * `factory` 自己造 `Pool` 并挂 `'connect'`：undici 的 Client 在 socket 真的建立时
 * 才 emit（不是 `new Client()` 的次数，也不是全局 diagnostics 观测），所以计数归属于
 * **这一代这一个池**。两代池对同一端点各自计数（见 test/daemon-pool.test.ts）。
 */
import { EnvHttpProxyAgent, Pool, fetch as undiciFetch } from "undici";
import { OneDevError } from "../runtime/error.js";
import { classifyTransportCause } from "../runtime/failure.js";
import {
	type HttpTransport,
	type PoolStats,
	type TransportInit,
	type TransportResponse,
	tagAttempts,
} from "../runtime/transport.js";
import { type BusyReason, createLimiter, isBusyReason } from "./limiter.js";
import {
	type RetryPolicy,
	isRetryableFailure,
	isRetryableStatus,
	retryDelayMs,
} from "./retry-policy.js";

export interface PoolOptions {
	/** 每代 HTTP 连接上限（默认 16，夹在 1..128）。 */
	connections?: number;
	/** 每代活动请求上限（默认 64，夹在 1..512）。 */
	maxActive?: number;
	/** 有界队列长度（默认 256，夹在 0..4096；0 = 不排队）。 */
	maxQueue?: number;
	/** 排队等待预算（默认 5000ms，夹在 1..120000）。 */
	waitBudgetMs?: number;
	connectTimeoutMs?: number;
	headersTimeoutMs?: number;
	bodyTimeoutMs?: number;
	autoSelectFamilyAttemptTimeoutMs?: number;
	/** GET 的额外重试次数（默认 2 ⇒ 最多 3 次尝试；夹在 0..5）。 */
	maxRetries?: number;
	retryBaseMs?: number;
	retryMaxDelayMs?: number;
	retryAfterCapMs?: number;
	/** 关闭宽限：超时后 destroy（默认 5000ms），避免 daemon 退出被旧连接挂住。 */
	closeGraceMs?: number;
	/** 代理环境（**显式传入**：不读 `process.env`，否则 daemon 启动者的环境会覆盖 Pi 会话）。 */
	env?: NodeJS.ProcessEnv;
	onEvent?: (event: { kind: "close-error"; message: string }) => void;
}

const DEFAULTS = {
	connections: 16,
	maxConnections: 128,
	maxActive: 64,
	maxActiveCap: 512,
	maxQueue: 256,
	maxQueueCap: 4096,
	waitBudgetMs: 5_000,
	waitBudgetCap: 120_000,
	connectTimeoutMs: 10_000,
	headersTimeoutMs: 30_000,
	bodyTimeoutMs: 30_000,
	autoSelectFamilyAttemptTimeoutMs: 2_000,
	maxRetries: 2,
	maxRetriesCap: 5,
	retryBaseMs: 200,
	retryMaxDelayMs: 2_000,
	retryAfterCapMs: 5_000,
	closeGraceMs: 5_000,
} as const;

/** 数值参数一律夹到安全区间（可配 ≠ 可无限）。 */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 代理环境：小写优先（与 undici 自己的取值顺序一致），显式 "" 表示"不代理"。 */
function proxyEnv(env: NodeJS.ProcessEnv): {
	httpProxy: string;
	httpsProxy: string;
	noProxy: string;
} {
	const pick = (lower: string, upper: string): string => env[lower] ?? env[upper] ?? "";
	return {
		httpProxy: pick("http_proxy", "HTTP_PROXY"),
		httpsProxy: pick("https_proxy", "HTTPS_PROXY"),
		noProxy: pick("no_proxy", "NO_PROXY"),
	};
}

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function abortError(): Error {
	const err = new Error("This operation was aborted");
	err.name = "AbortError";
	return err;
}

/** 结构化拒绝：队列满/预算超时/关闭 ⇒ RUNTIME_BUSY（attempts 0）；排队中取消 ⇒ CANCELLED。 */
function busyError(reason: BusyReason): OneDevError {
	if (reason.kind === "cancelled") {
		const message = "request cancelled while queued (never sent upstream)";
		return new OneDevError(message, undefined, false, {
			cause: { code: "CANCELLED", phase: "request", message, attempts: 0 },
		});
	}
	const detail =
		reason.kind === "queue-full"
			? `bounded queue full (${String(reason.waiting)} waiting)`
			: reason.kind === "wait-budget"
				? `queue wait budget exceeded after ${String(reason.waitedMs)}ms`
				: "pool closed (generation retired)";
	const message = `runtime busy: ${detail}`;
	return new OneDevError(message, undefined, false, {
		cause: { code: "RUNTIME_BUSY", phase: "request", message, attempts: 0 },
	});
}

function transportError(err: unknown, method: string, url: string, attempts: number): OneDevError {
	const message = `request failed (${method} ${url}): ${describeError(err)}`;
	return new OneDevError(message, undefined, false, {
		cause: classifyTransportCause(err, { attempts }),
	});
}

/** 可取消的退避等待。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(abortError());
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(abortError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function createPool(opts: PoolOptions = {}): HttpTransport {
	const connections = clampInt(opts.connections, DEFAULTS.connections, 1, DEFAULTS.maxConnections);
	const maxActive = clampInt(opts.maxActive, DEFAULTS.maxActive, 1, DEFAULTS.maxActiveCap);
	const maxQueue = clampInt(opts.maxQueue, DEFAULTS.maxQueue, 0, DEFAULTS.maxQueueCap);
	const waitBudgetMs = clampInt(
		opts.waitBudgetMs,
		DEFAULTS.waitBudgetMs,
		1,
		DEFAULTS.waitBudgetCap
	);
	const connectTimeoutMs = clampInt(opts.connectTimeoutMs, DEFAULTS.connectTimeoutMs, 1, 600_000);
	const headersTimeoutMs = clampInt(opts.headersTimeoutMs, DEFAULTS.headersTimeoutMs, 1, 600_000);
	const bodyTimeoutMs = clampInt(opts.bodyTimeoutMs, DEFAULTS.bodyTimeoutMs, 1, 600_000);
	const autoSelectFamilyAttemptTimeoutMs = clampInt(
		opts.autoSelectFamilyAttemptTimeoutMs,
		DEFAULTS.autoSelectFamilyAttemptTimeoutMs,
		1,
		60_000
	);
	const policy: RetryPolicy = {
		maxRetries: clampInt(opts.maxRetries, DEFAULTS.maxRetries, 0, DEFAULTS.maxRetriesCap),
		baseMs: clampInt(opts.retryBaseMs, DEFAULTS.retryBaseMs, 1, 60_000),
		maxDelayMs: clampInt(opts.retryMaxDelayMs, DEFAULTS.retryMaxDelayMs, 1, 300_000),
		afterCapMs: clampInt(opts.retryAfterCapMs, DEFAULTS.retryAfterCapMs, 1, 300_000),
	};
	const closeGraceMs = clampInt(opts.closeGraceMs, DEFAULTS.closeGraceMs, 1, 120_000);

	const limiter = createLimiter({ maxActive, maxQueue, waitBudgetMs });
	const report = (event: { kind: "close-error"; message: string }): void => {
		opts.onEvent?.(event);
	};

	let connects = 0;
	let upstreamRequests = 0;
	let retries = 0;
	let closed = false;

	const agent = new EnvHttpProxyAgent({
		allowH2: false,
		proxyTunnel: true,
		connections,
		pipelining: 1,
		headersTimeout: headersTimeoutMs,
		bodyTimeout: bodyTimeoutMs,
		connect: {
			timeout: connectTimeoutMs,
			autoSelectFamilyAttemptTimeout: autoSelectFamilyAttemptTimeoutMs,
		},
		...proxyEnv(opts.env ?? {}),
		factory: (origin: string, options: Record<string, unknown>) => {
			// SAFETY: undici 的 factory 签名是 (origin, Agent.Options) => Dispatcher；d.ts 里
			// 这个参数类型写作 `Object`，我们用一个开放袋子接住再交给 Pool（运行时同一份选项）。
			const pool = new Pool(origin, options as unknown as ConstructorParameters<typeof Pool>[1]);
			// 真实建连事实：Client 在 socket 真的建立后才 emit 'connect'（Pool 逐个转发），
			// 计数通过闭包归**本代本池**——不需要额外持有 Pool 引用（Agent 自己会持有；
			// 轮 1 那个只写不读的 `factoryPools` 数组是死状态，每代白泄漏一个引用）。
			pool.on("connect", () => {
				connects += 1;
			});
			return pool;
		},
	});

	const acquire = async (signal?: AbortSignal) => {
		try {
			return await limiter.acquire(signal);
		} catch (reason: unknown) {
			throw busyError(isBusyReason(reason) ? reason : { kind: "queue-full", waiting: 0 });
		}
	};

	const dispatch = async (url: string, init: TransportInit | undefined, signal?: AbortSignal) => {
		const method = (init?.method ?? "GET").toUpperCase();
		// 🔴 只对幂等 GET 自动重试（决议 #168 §4）：写请求连额度都没有。
		const maxAttempts = method === "GET" ? 1 + policy.maxRetries : 1;
		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			const lease = await acquire(signal);
			upstreamRequests += 1;
			let res: TransportResponse;
			try {
				// SAFETY: undici 的 RequestInit 与 lib 内置的同名类型定义来源不同（Blob/iterable
				// 细节不一致），但这里的字段只有 method/headers/body(string|Uint8Array)/signal，
				// 结构上完全落在 undici 的入参里；断言只用于跨库类型边界。
				const undiciInit = {
					method,
					headers: init?.headers,
					body: init?.body,
					signal: init?.signal,
					dispatcher: agent,
				} as unknown as Parameters<typeof undiciFetch>[1];
				// SAFETY: undici 的 Response 结构上满足 TransportResponse（ok/status/statusText/
				// headers/text/arrayBuffer/body.cancel）；断言只用于跨库类型边界。
				res = (await undiciFetch(url, undiciInit)) as unknown as TransportResponse;
			} catch (err) {
				lease.release();
				const cancelled = signal?.aborted === true || !isRetryableFailure(err);
				if (attempt < maxAttempts && !cancelled) {
					retries += 1;
					await sleep(retryDelayMs(attempt, policy), signal);
					continue;
				}
				throw transportError(err, method, url, attempt);
			}
			lease.release();
			if (attempt >= maxAttempts || !isRetryableStatus(res.status))
				return tagAttempts(res, attempt);
			// 可重试状态：先丢弃该响应体（不读它，避免"响应已开始"却重放），再按 Retry-After 退避。
			await res.body?.cancel().catch(() => {});
			retries += 1;
			await sleep(
				retryDelayMs(attempt, policy, res.status === 429 ? res.headers.get("retry-after") : null),
				signal
			);
		}
		// 循环必然在 return/throw 处结束；这一行只为满足类型收窄（不会执行）。
		throw new Error("pi-onedev: unreachable retry state");
	};

	let closing: Promise<void> | null = null;

	const close = (): Promise<void> => {
		if (closing !== null) return closing;
		closed = true;
		limiter.close();
		closing = (async (): Promise<void> => {
			let timedOut = false;
			const grace = new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					timedOut = true;
					resolve();
				}, closeGraceMs);
				timer.unref?.();
			});
			const closingAgent = agent.close().then(
				() => undefined,
				(err: unknown) => {
					report({ kind: "close-error", message: `agent.close failed: ${describeError(err)}` });
				}
			);
			await Promise.race([closingAgent, grace]);
			if (!timedOut) return;
			report({
				kind: "close-error",
				message: `agent.close exceeded ${String(closeGraceMs)}ms; destroyed (in-flight requests were abandoned)`,
			});
			await agent.destroy().catch((err: unknown) => {
				report({ kind: "close-error", message: `agent.destroy failed: ${describeError(err)}` });
			});
		})();
		return closing;
	};

	return {
		fetch(url: string, init?: TransportInit): Promise<TransportResponse> {
			return dispatch(url, init, init?.signal);
		},
		stats(): PoolStats {
			const l = limiter.stats();
			return {
				activeRequests: l.active,
				waiting: l.waiting,
				maxWaiting: l.maxWaiting,
				waitMsTotal: l.waitMsTotal,
				upstreamRequests,
				retries,
				busyRejections: l.busyRejections,
				connects,
				closed,
			};
		},
		close,
	};
}
