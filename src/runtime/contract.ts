/**
 * 统一客户端契约（pi-onedev#171；地图 #163「运行时协议与模块边界」决议 #165）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要有这一层（病史）
 * ---------------------------------------------------------------------------
 * 现状是 30+ 个业务模块直接 `import type { OneDevClient } from "./client.js"`，
 * 也就是说**类型位置上钉的是实现类**：想让业务模块跑在 daemon/UDS 之上，就必须
 * 让 UDS 客户端伪装成同一个类（继承空的 Direct、或把类型互相强奸），"端口"并不存在。
 *
 * 本文件把**公开面**抽成契约：`OneDevClientContract`。于是：
 *   - `DirectOneDevClient implements OneDevClientContract`（本轮唯一实现）；
 *   - `export type OneDevClient = OneDevClientContract`（client.ts 里的兼容别名），
 *     业务模块里那一行 `cli: OneDevClient` **一个字都不用改**，但它的类型位置真的
 *     从「实现」变成了「契约」；
 *   - W2 的 `UdsOneDevClient` 只要满足同一份契约即可被同一批业务模块消费，
 *     无需触碰任何业务断言。
 *
 * ---------------------------------------------------------------------------
 * 分层（无环；check:deep 用 knip + dpdm 强制）
 * ---------------------------------------------------------------------------
 *   types.ts / list-envelope.ts   （叶子：wire 形状与完整性契约）
 *        ↑
 *   runtime/contract.ts           （本文件：类型与契约，零运行时依赖）
 *        ↑
 *   runtime/failure.ts → runtime/error.ts → runtime/http-wire.ts → client.ts
 *        ↑
 *   runtime/metrics.ts            （进程级事实，只被 client/vault 记账）
 *   业务模块（issues/*、ready、schema…）**只允许**依赖 contract + error。
 *
 * 本文件只放**类型**（无运行时值）：契约是实现无关的，谁都可以满足它。
 */

import type { ListCompleteness } from "../list-envelope.js";
import type { User } from "../types.js";
import type { PoolStats } from "./transport.js";

/** 受约束的 HTTP 方法面（客户端只允许这四种，见 http-wire.ts 的路径护栏）。 */
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/** 查询参数表：`undefined` 值的键**不上线**（见 buildApiUrl）。 */
export type Query = Record<string, string | number | undefined>;

/**
 * Stable machine-readable error classification (wayfinder vNext contract).
 * Surfaced in every tool-layer error envelope so callers can branch without
 * parsing Chinese prose:
 * - AUTH / NOT_FOUND / VALIDATION / STATE_TRANSITION / CONFLICT / UPSTREAM map
 *   from HTTP status (see errors.ts errorCodeFromStatus)
 * - REF_AMBIGUOUS: bare/ambiguous issue ref cannot be uniquely located
 * - WIRE_HYGIENE: request body rejected client-side (corruption guard, B)
 * - CANCELLED: caller aborted the call (pi-onedev#181；决议 #168 §2)
 * - UNKNOWN: everything else
 *
 * 🔴 成员数固定**十个**（pi-onedev#181 起）：前九个从 client.ts 移入本文件时语义与取值
 * 集合零变化；第十个 `CANCELLED` 补的是 #168 §2 的原文要求「daemon 崩溃为
 * DAEMON_DISCONNECTED，**不与取消混为 fetch failed**」的取消侧 —— 取消必须与真实未知
 * 错误在**信封唯一可分支的字段**上可区分。`DAEMON_DISCONNECTED` 仍落 `UPSTREAM`
 * （传输失败，与取消是两个不同事实）；只有取消映射为自身。
 * （`test/error-envelope.test.ts` 与工具层信封逐字段钉住它们。）
 */
export type ErrorCode =
	| "AUTH"
	| "NOT_FOUND"
	| "REF_AMBIGUOUS"
	| "VALIDATION"
	| "STATE_TRANSITION"
	| "CONFLICT"
	| "WIRE_HYGIENE"
	| "UPSTREAM"
	| "CANCELLED"
	| "UNKNOWN";

export interface RequestOptions {
	query?: Query;
	body?: unknown;
	/** Return the body as ArrayBuffer instead of decoded text (binary endpoints, e.g. build log streams). */
	binary?: boolean;
	/**
	 * 状态帧监视（pi-onedev#265）：响应正文按 OneDev build-log 二进制帧增量解码 —— 正长度
	 * 日志条目字节直接跳过（不分配/不解析），只收集负长度 status 帧；见到 `stopStatuses`
	 * 中的状态名立即取消正文并返回 `{status}`，流结束/断帧则返回最后见到的 status（可能缺席）。
	 * 与 `binary` 互斥；不整包缓冲，因此不受 UDS 8 MiB 二进制帧上限约束。
	 */
	statusStream?: readonly string[];
	/**
	 * 覆盖请求 `content-type`。默认 `application/json`（仅当有 body 时）。
	 * 需要精确头的端点必须显式给：附件上传是 `application/octet-stream`
	 * （`IssueResource.uploadAttachment` 的 `@Consumes`，发 json 会 415）。
	 */
	contentType?: string;
	/**
	 * 调用方取消信号（pi-onedev#172；决议 #168「全链 AbortSignal」）。
	 *
	 * Direct 实现把它直接交给 fetch；UDS 实现把它翻成 `cancel{requestId}` 帧，
	 * 由 daemon 侧该请求自己的 AbortController 打断下游 fetch。同一个信号只影响
	 * **本次调用**——共享 me 的实现必须按订阅者引用计数，最后一个订阅者离开才取消上游。
	 */
	signal?: AbortSignal;
}

/**
 * 单次读的取消面（pi-onedev#172 轮 3；轮 2 判词 P2-1）。
 *
 * 🔴 为什么分页需要**独立的**选项对象（而不是复用 `RequestOptions`）：一次分页是 N 次
 * 请求的生命期，而取消是贯穿这个生命期的属性（页间 "已排队未发" 与页内 "在途 fetch"
 * 两种落点）。把它当成单次请求的 `RequestOptions` 传，就会在 "第 1 页返回后、第 2 页
 * 发出前" 这一段丢掉信号：那正是两次请求之间的空白区。
 *
 * 同一个形状也用于单次 `get`：分页的每页就是一次 `get`，两者消费的是**同一个信号**。
 */
export interface ReadOptions {
	/** 调用方取消信号：交给下游 fetch（Direct）或翻成 cancel 帧（UDS）。 */
	signal?: AbortSignal;
}

/**
 * 一次**站点文件落盘下载**的结果（pi-onedev#192）。
 *
 * 🔴 只回**文件描述**，永不回字节：64 MiB 走 base64 帧会同时撞上 8 MiB 协议上限与内存膨胀。
 * 落盘发生在 daemon 侧（凭证只在 daemon），业务层只负责把它搬到 outputPath 并清理临时文件。
 */
export interface SiteDownloadResult {
	/** 临时文件的绝对路径（在 `root` 之下，客户/业务层必须先校验再使用）。 */
	path: string;
	/** 本次下载独占的临时根（业务层据此校验 path 归属 + 清理整个 uuid 目录）。 */
	root: string;
	bytes: number;
	contentType: string | null;
	/** 落盘内容的 sha256（流式计算，证据链字段）。 */
	sha256: string;
	fileName: string;
}

/** 一次分页拉取的结果 + 完整性事实（pi-onedev#112）。 */
export interface PagedResult<T> {
	items: T[];
	/** 分页器**观察到**的取尽事实（短页/空页）；
	 * "没证明取尽" ≠ "还有"，转成响应字段只能走 `listCompleteness`。 */
	exhausted: boolean;
	completeness: ListCompleteness;
}

// ---------------------------------------------------------------------------
// 计量快照（pi-onedev#171 决议 #168「指标分别统计上游请求、凭证调用、实际建连、
// 队列和延迟，不以请求减少冒充建连减少」）
// ---------------------------------------------------------------------------

/** 上游请求计数（按方法分开：GET 只读、写请求不可重放，两者不能混成一个数）。 */
export interface RequestStats {
	total: number;
	byMethod: Record<string, number>;
}

/** 请求延迟（**只统计 fetch 往返到响应头**，不含读体；count = 被计时的请求数）。 */
export interface LatencyStats {
	count: number;
	total: number;
	max: number;
	last: number;
}

/**
 * `/users/me` 的近端缓存命中 vs 真的打到上游（W4 会在此之上做 single-flight）。
 *
 * 🔴 「尝试」与「成功」是两本账（pi-onedev#171 轮 2 / P2-5）：W4 的验收项
 * 「失败不缓存」必须可被计数区分——失败后 `cacheHits` 不动、`upstreamOk` 不涨，
 * 但 `upstreamAttempts` 会涨（真的又打了一次上游）。一个单一 `upstream` 计数
 * 无法区分这两种事实，等于把两个相反的结论映射到同一个数字上。
 */
export interface MeStats {
	/** 向上游发出的身份请求**尝试**次数（包含失败的那次）。 */
	upstreamAttempts: number;
	/** 向上游发出的身份请求**成功**次数（只有拿到 `User` 才 +1）。 */
	upstreamOk: number;
	/** 命中近端缓存的次数（命中不产生任何上游请求）。 */
	cacheHits: number;
}

/**
 * 有界队列计数。**本轮恒 0**：连接池/队列是 W4（#174）的施工面，这里是它的接线位，
 * 不是占位字符串——`waiting`/`maxWaiting`/`waitMsTotal` 都是与其它计数并列的真实字段，
 * W4 只需在真实入队/出队点调用记录函数即可让它们动起来。
 */
export interface QueueStats {
	waiting: number;
	maxWaiting: number;
	waitMsTotal: number;
}

/**
 * 真实 TCP 建连事实。
 *
 * 🔴 边界（决议 #168 的硬要求）：`observed` 是**进程级真实建连**计数，来源只有
 * `node:diagnostics_channel` 的 `undici:client:connected`（socket 真的建立时才发）。
 * 它**不是** `new Client()` 的次数，也**不是** `new OneDevClient()` 的次数——
 * 同源多客户端会共享同一端点计数。per-account 连接池归属是 W4 的事。
 */
interface ConnectionStats {
	/** `host:port` → 建连次数（进程级，跨账号共享同一端点）。 */
	observed: Record<string, number>;
	/** 事实来源（唯一合法值）：undici 建连成功事件。 */
	source: "undici:client:connected";
}

/** `metricsSnapshot()` 的完整形状：JSON 可序列化，字段名固定（W6 doctor 消费）。 */
export interface ClientMetricsSnapshot {
	account: string;
	server: string;
	requests: RequestStats;
	latencyMs: LatencyStats;
	/** 本账号经 pi-vault-rust 解析凭证的次数（token 账号恒 0）。 */
	credentialResolutions: number;
	me: MeStats;
	queue: QueueStats;
	connections: ConnectionStats;
	/**
	 * 本代 scoped 连接池的真实事实（pi-onedev#174）。
	 *
	 * 🔴 只在 daemon 路径（每代注入一份池）出现：Direct 路径没有池，字段缺席而不是「全 0」——
	 * 两者必须可区分（「没测量」≠「测到 0」）。queue 三值在有池时取自这里，因此
	 * waiting/maxWaiting/waitMsTotal 是**真值**，不是 W1 的恒 0 接线位。
	 */
	pool?: PoolStats;
}

/**
 * 统一客户端契约：**现有 `OneDevClient` 的公开面**，一项不多一项不少。
 *
 * 业务模块（含 Codemode）只依赖本接口；Direct 与 W2 的 UDS 实现都必须满足它。
 * `metricsSnapshot()` 是本轮新增成员（可观测性），其余成员是从实现类原样提升的。
 */
export interface OneDevClientContract {
	/** 规范化后的 server 基址（`protocol//host[/path]`，无尾斜杠）。 */
	readonly server: string;
	/** Basic 认证用户名（`ResolvedAccount.login ?? name`）。 */
	readonly accountName: string;
	/** 把任意文本里出现的凭据替换成 `***`。 */
	mask(text: string): string;
	request(method: HttpMethod, path: string, opts?: RequestOptions): Promise<unknown>;
	get<T = unknown>(path: string, query?: Query, options?: ReadOptions): Promise<T>;
	post(path: string, body?: unknown, query?: Query): Promise<unknown>;
	put(path: string, body?: unknown): Promise<unknown>;
	del(path: string): Promise<unknown>;
	getPagedResult<T>(
		path: string,
		query?: Query,
		limit?: number,
		options?: ReadOptions
	): Promise<PagedResult<T>>;
	getPaged<T>(path: string, query?: Query, limit?: number, options?: ReadOptions): Promise<T[]>;
	/**
	 * 当前认证用户（近端缓存；命中/上游分别计入 `me`）。
	 *
	 * 🔴 `signal` 是**契约成员**（pi-onedev#172 轮 2 / P1-1）：未命中缓存的那一次上游身份
	 * 请求必须能被调用方取消。UDS 实现把它翻成 `cancel{requestId}` 帧；Direct 实现把它
	 * 交给下游 fetch。缓存命中不产生上游请求，因此不需要 signal 就已经返回。
	 */
	me(signal?: AbortSignal): Promise<User>;
	/**
	 * 把一个**站点路径**（`/~downloads/...`，不是 `/~api` 路径）下载到临时文件
	 * （pi-onedev#192）。
	 *
	 * 🔴 为什么单独一个成员而不是复用 `request`：`request` 的路径面被 `assertSafeApiPath`
	 * 钉在 `/~api` 下，二进制回传还有 8 MiB 的 base64 上限；落盘通道两者都不适用。
	 * 判据仍共享：路径白名单是 `runtime/download-path.ts` 的同一份实现，daemon 入站校验
	 * 也走它。
	 */
	downloadSitePath(sitePath: string, options?: ReadOptions): Promise<SiteDownloadResult>;
	/** 本账号的计量快照（进程级事实的 per-account 视图）。 */
	metricsSnapshot(): ClientMetricsSnapshot;
}
