/**
 * 进程级计量（pi-onedev#171；决议 #168「指标分别统计上游请求、凭证调用、实际建连、
 * 队列和延迟，不以请求减少冒充建连减少」）。
 *
 * ---------------------------------------------------------------------------
 * 一条硬边界：什么叫"建连"
 * ---------------------------------------------------------------------------
 * 本仓地图里已经写死一条架构事实：**`new OneDevClient()` 不等于新建了一条 TCP 连接**。
 * 所以 `connections.observed` 的唯一数据源是 `node:diagnostics_channel` 的
 * `undici:client:connected` —— socket 真的建立时 undici 才发这个事件
 * （message = `{ connectParams: { host, hostname, port, protocol, version }, connector, socket }`）。
 *
 * 🔴 因此本文件：
 *   - **不 import 'undici'**（它不是本包依赖：`files` 只发 dist，装不到 undici 就等于运行时崩）；
 *   - 绝不把 `new Client()` / `new OneDevClient()` 的次数当连接数（那是"对象数冒充连接数"）。
 *
 * `observed` 是**进程级**事实：同一 host:port 上的多个客户端/多个账号共享同一个计数
 * （它们的 socket 确实落在了同一个端点）。per-account 连接池归属是 W4（#174）的事，
 * 本轮不假装有。
 *
 * ---------------------------------------------------------------------------
 * 订阅者：进程级单例 + 引用计数释放
 * ---------------------------------------------------------------------------
 * 构造 N 个客户端**不得**挂 N 个 diagnostics 监听器（否则一次建连会被记 N 次，
 * 而且进程里每多一个客户端就多一份常驻监听）。所以：
 *   - 第 1 个客户端 acquire ⇒ 订阅一次；
 *   - 第 N 个 ⇒ 仍是同一个订阅（引用计数 +1）；
 *   - 全部 dispose ⇒ 引用计数归零 ⇒ 真的 `unsubscribe`。
 *
 * 账号级计数（requests/latency/me/credential）以 `server|account` 为键，是
 * "进程级事实的 per-account 视图"：同一账号的多个客户端看到同一份数（W3 的代际隔离
 * 会把键扩成 `server|account|generation`）。
 */

import diagnosticsChannel from "node:diagnostics_channel";
import type {
	ClientMetricsSnapshot,
	HttpMethod,
	LatencyStats,
	MeStats,
	QueueStats,
	RequestStats,
} from "./contract.js";

/** 唯一合法的建连事实来源。 */
const CONNECTED_CHANNEL = "undici:client:connected";

/** `host:port` → 真实建连次数（进程级，跨账号共享同一端点）。 */
const observedConnections = new Map<string, number>();

/** 当前持有观测订阅的客户端个数。 */
let observerRefs = 0;

function endpointOf(message: unknown): string | undefined {
	const params = (message as { connectParams?: Record<string, unknown> } | undefined)
		?.connectParams;
	if (!params || typeof params !== "object") return undefined;
	// undici 的 connectParams.host 就是 `${hostname}:${port}`（实测 Node v24.18.0）。
	if (typeof params.host === "string" && params.host.length > 0) return params.host;
	if (typeof params.hostname === "string" && params.port !== undefined)
		return `${params.hostname}:${String(params.port)}`;
	return undefined;
}

/** diagnostics 回调：只记"真的建了一条连"这一件事。 */
function onConnected(message: unknown): void {
	const endpoint = endpointOf(message);
	if (!endpoint) return;
	observedConnections.set(endpoint, (observedConnections.get(endpoint) ?? 0) + 1);
}

interface Bucket {
	requests: RequestStats;
	latencyMs: LatencyStats;
	credentialResolutions: number;
	me: MeStats;
	queue: QueueStats;
}

const buckets = new Map<string, Bucket>();

function newBucket(): Bucket {
	return {
		requests: { total: 0, byMethod: {} },
		latencyMs: { count: 0, total: 0, max: 0, last: 0 },
		credentialResolutions: 0,
		// 尝试 / 成功 / 命中 三本账分开：失败不缓存必须能被计数区分（P2-5）。
		me: { upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 },
		// W4（#174）接线位：有界队列的真实入队/出队点会写 waiting/maxWaiting/waitMsTotal。
		// 本轮恒 0——是**真实的零**（没有人排队），不是占位字符串。
		queue: { waiting: 0, maxWaiting: 0, waitMsTotal: 0 },
	};
}

/** 规范化 server 基址（protocol//host[/path]，去尾斜杠）：客户端与计量键必须算出同一个值。 */
export function normalizeServer(server: string): string {
	try {
		const parsed = new URL(server);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
	} catch {
		return server.replace(/\/+$/, "");
	}
}

/** 账号级计量的键（配置侧与客户端侧必须算出同一个键，否则凭证计数会"丢账"）。 */
function accountKey(server: string, accountName: string): string {
	return `${normalizeServer(server)}|${accountName}`;
}

function bucketFor(key: string): Bucket {
	const existing = buckets.get(key);
	if (existing) return existing;
	const created = newBucket();
	buckets.set(key, created);
	return created;
}

/** 一个客户端的计量句柄（记账 + 快照 + 释放订阅）。 */
export interface ClientMetrics {
	recordRequest(method: HttpMethod, durationMs: number): void;
	/** 一次上游身份请求的**尝试**（在 await 之前调用：失败也要记下“打过”）。 */
	recordMeAttempt(): void;
	/** 一次上游身份请求的**成功**（只有真的拿到 User 才调用）。 */
	recordMeOk(): void;
	recordMeCacheHit(): void;
	snapshot(): ClientMetricsSnapshot;
	/** 引用计数 -1；归零时真的退订进程级建连观测。 */
	dispose(): void;
}

/** 客户端构造点调用：拿句柄并（首次）订阅建连事件。 */
export function acquireClientMetrics(server: string, accountName: string): ClientMetrics {
	const key = accountKey(server, accountName);
	const bucket = bucketFor(key);
	observerRefs += 1;
	if (observerRefs === 1) diagnosticsChannel.subscribe(CONNECTED_CHANNEL, onConnected);
	let released = false;
	return {
		recordRequest(method, durationMs) {
			bucket.requests.total += 1;
			bucket.requests.byMethod[method] = (bucket.requests.byMethod[method] ?? 0) + 1;
			const ms = Math.max(0, durationMs);
			bucket.latencyMs.count += 1;
			bucket.latencyMs.total += ms;
			bucket.latencyMs.last = ms;
			if (ms > bucket.latencyMs.max) bucket.latencyMs.max = ms;
		},
		recordMeAttempt() {
			bucket.me.upstreamAttempts += 1;
		},
		recordMeOk() {
			bucket.me.upstreamOk += 1;
		},
		recordMeCacheHit() {
			bucket.me.cacheHits += 1;
		},
		snapshot() {
			return {
				account: accountName,
				server,
				requests: { total: bucket.requests.total, byMethod: { ...bucket.requests.byMethod } },
				latencyMs: { ...bucket.latencyMs },
				credentialResolutions: bucket.credentialResolutions,
				me: { ...bucket.me },
				queue: { ...bucket.queue },
				connections: {
					observed: Object.fromEntries(observedConnections),
					source: CONNECTED_CHANNEL,
				},
			};
		},
		dispose() {
			if (released) return;
			released = true;
			observerRefs -= 1;
			if (observerRefs === 0) diagnosticsChannel.unsubscribe(CONNECTED_CHANNEL, onConnected);
		},
	};
}

/**
 * 凭证解析记账（pi-vault-rust 真实调用点，见 vault.ts）。
 * 用配置侧的 `server`/`login` 算键，必须与客户端构造时算出的键一致。
 */
export function recordCredentialResolution(server: string, accountName: string): void {
	bucketFor(accountKey(server, accountName)).credentialResolutions += 1;
}

/** 当前 diagnostics 订阅的引用计数（持有连接的客户端个数）。 */
export function connectionObserverRefCount(): number {
	return observerRefs;
}
