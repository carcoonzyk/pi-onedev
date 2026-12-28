/**
 * HTTP 传输端口（pi-onedev#174；决议 #168 §3）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要抽这一层
 * ---------------------------------------------------------------------------
 * W4 之前 `DirectOneDevClient` 直接调 `globalThis.fetch`：宿主进程的全局 dispatcher 是谁
 * 就跟着谁，daemon 无法按账号代际给一份**受约束**的连接池，也无法把"活动请求/排队/真实建连"
 * 归到某一代。本文件定义客户端唯一依赖的传输端口，于是：
 *   - Direct 路径（Pi 宿主内）不传 transport ⇒ 仍用宿主全局 fetch（**裁决 A 的硬约束**：
 *     不在宿主里改 dispatcher、不套 W4 池）；
 *   - daemon 路径每代注入一份 `createPool()`（daemon/pool.ts）⇒ 池与 agent 归该代所有。
 *
 * 🔴 本文件**不 import undici**：纯类型 + 两个符号工具（attempts 标记），被 client.ts 与
 * daemon 两侧共享。谁把 undici 拉进 Direct 路径，谁就让宿主加载一份不该加载的传输库。
 *
 * 请求/响应用**自己的最小形状**而不是 lib.dom 的 RequestInit/Response：undici 8 的
 * `RequestInit`/`Response` 与 TS 内置 lib 的同名类型在 `body`/`headers` 上不兼容
 * （Blob / iterable 的差异），强行互相赋值就要么捏造断言、要么把 undici 类型泄漏进
 * 每个业务模块。这里只声明我们真的用到的面：方法、头、字符串/字节体、signal；以及
 * ok/status/statusText/text/arrayBuffer/body.cancel/body.getReader。
 */
export interface TransportInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	signal?: AbortSignal;
}

/** 流式正文读取器的最小面（web ReadableStreamDefaultReader 结构兼容）。 */
export interface ChunkReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): Promise<void>;
}

/** 响应里我们真的消费的那部分（undici Response 结构上满足它）。 */
export interface TransportResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly statusText: string;
	/** 响应头（只用到 get：重试策略读 429 的 Retry-After）。 */
	headers: { get(name: string): string | null };
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
	body: { cancel(reason?: unknown): Promise<void>; getReader?: () => ChunkReader } | null;
}

export interface PoolStats {
	/** 已占用配额、正在等响应头的请求数。 */
	activeRequests: number;
	/** 当前在队列里等待配额的请求数。 */
	waiting: number;
	/** 历史最大排队长度（0 ⇒ 从未排队）。 */
	maxWaiting: number;
	/** 累计排队等待毫秒（只统计真的入队过的请求）。 */
	waitMsTotal: number;
	/** 真的发给上游的尝试次数（含重试；不含被 RUNTIME_BUSY 拒掉的）。 */
	upstreamRequests: number;
	/** 额外尝试次数（重试次数，成功或失败都算）。 */
	retries: number;
	/** 因队列满 / 等待预算超时被拒的次数（决定 RUNTIME_BUSY 的那两次拒绝）。 */
	busyRejections: number;
	/** 本代池观测到的**真实 TCP 建连**次数（undici Client 的 'connect' 事件）。 */
	connects: number;
	/** 池已关闭（代际回收 / daemon 退出）：不再接新请求。 */
	closed: boolean;
}

export interface HttpTransport {
	fetch(url: string, init?: TransportInit): Promise<TransportResponse>;
	stats(): PoolStats;
	/** 幂等：并发调用返回同一个 promise；失败不抛（诊断由实现上报）。 */
	close(): Promise<void>;
}

/**
 * 「这次响应是第几次尝试」的标记。
 *
 * 为什么用 symbol 挂在响应对象上而不是改返回类型：传输端口要保持**可替换 fetch 的最小面**
 * （`fetch(url, init) => Promise<Response>`），而 `attempts` 必须能进结构化病因
 * （决议 #168「错误保留 … attempts」）。挂在响应对象上既不改契约，也不污染 JSON。
 */
const ATTEMPTS = Symbol.for("pi-onedev.transport.attempts");

export function tagAttempts<T extends TransportResponse>(res: T, attempts: number): T {
	Object.defineProperty(res, ATTEMPTS, { value: attempts, enumerable: false, configurable: true });
	return res;
}

/**
 * 宿主全局 `fetch` 的 Response → 本端口的响应面（Direct 路径的唯一桥接点）。
 *
 * SAFETY: 全局 Response 结构上满足 TransportResponse（ok/status/statusText/text/
 * arrayBuffer/body.cancel）；这里只收窄声明面，不复制、不包装运行时对象。
 */
export function asTransportResponse(res: Response): TransportResponse {
	return res as unknown as TransportResponse;
}

/**
 * 取流式正文读取器（增量读字节的唯一入口）。
 *
 * 传输端口的 `body` 声明了可选的 `getReader`；Node 全局 fetch 与 undici 的 Response 在
 * 运行时都有 ReadableStream#getReader。读不到时返回 null，调用方退回 `arrayBuffer()`
 * （测试替身没有流时判据不降级）。
 */
export function readerOf(res: TransportResponse): ChunkReader | null {
	const body = res.body;
	if (body !== null && typeof body?.getReader === "function") return body.getReader();
	return null;
}

export function attemptsOf(res: TransportResponse, fallback = 1): number {
	const value = (res as TransportResponse & { [ATTEMPTS]?: unknown })[ATTEMPTS];
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
