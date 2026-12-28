/**
 * HTTP layer for the OneDev REST API (~api) — the **Direct** implementation.
 *
 * Conventions ported from pi-gitea-rust's client:
 * - The PAT travels as the HTTP Basic password (username is arbitrary); it
 *   NEVER appears in errors, output, or logs — every snippet passes through
 *   mask() first.
 * - Errors carry the HTTP status code plus a short response-body summary:
 *   `HTTP <code>: <snippet>` (401 gets an explicit unauthorized hint).
 * - Collection endpoints require offset+count paging params.
 *
 * Outbound-URL hardening: the host is fixed by the account's configured
 * server (validated http/https at construction); request paths are restricted
 * to a safe character set and must stay on the configured origin, so tool
 * parameters can never redirect a call elsewhere.
 *
 * ---------------------------------------------------------------------------
 * pi-onedev#171 分层（本文件只做「Direct 传输 + 实现类」，其余各归其位）
 * ---------------------------------------------------------------------------
 *   ./runtime/contract.js   —— 统一契约 `OneDevClientContract` + 传输面类型（纯类型）
 *   ./runtime/error.js      —— `OneDevError`（+ 可选结构化 cause）
 *   ./runtime/http-wire.js  —— 路径护栏 / 正文编码 / 纯函数 wire 成形
 *   ./runtime/failure.js    —— 传输失败的病因分类
 *   ./runtime/metrics.js    —— 计量（真实建连、请求、延迟、凭证、me）
 *
 * 本文件把类改名为 `DirectOneDevClient`，并 `export type OneDevClient =
 * OneDevClientContract`：30+ 业务模块的 `cli: OneDevClient` 一行都不用改，但
 * **类型位置真的从实现变成了契约**（W2 的 UDS 客户端可被同一批模块消费）。
 */

import type {
	ClientMetricsSnapshot,
	ErrorCode,
	HttpMethod,
	OneDevClientContract,
	PagedResult,
	Query,
	ReadOptions,
	RequestOptions,
	SiteDownloadResult,
} from "./runtime/contract.js";
import { noteDirectConstruction } from "./runtime/direct-construction-census.js";
import { assertSafeDownloadPath } from "./runtime/download-path.js";
import { OneDevError } from "./runtime/error.js";
import { configInvalidCause, httpStatusCause } from "./runtime/failure.js";
import { assertCleanStringBody } from "./runtime/http-wire.js";
import { buildApiUrl } from "./runtime/http-wire.js";
import { asFetchBody, encodeRequestBody } from "./runtime/http-wire.js";
import { sanitize, sanitizeCredential } from "./runtime/http-wire.js";
import { readStatusFrames } from "./runtime/log-frames.js";
import { type SingleFlight, createSingleFlight } from "./runtime/me-flight.js";
import { type ClientMetrics, acquireClientMetrics } from "./runtime/metrics.js";
import { PAGE_SIZE, pagedThrough } from "./runtime/paging.js";
import { downloadSiteFile } from "./runtime/site-download.js";
import { wrapTransportFailure } from "./runtime/transport-failure.js";
import {
	type HttpTransport,
	type TransportInit,
	type TransportResponse,
	asTransportResponse,
	attemptsOf,
} from "./runtime/transport.js";
import type { ResolvedAccount, User } from "./types.js";

// 兼容再导出：~50 处 `import { OneDevError } from "./client.js"` 保持不动。
export { OneDevError } from "./runtime/error.js";
export type { ClientMetricsSnapshot, ErrorCode, HttpMethod, PagedResult, Query, RequestOptions };
export { encodeRequestBody, sanitize };

/**
 * 分页批大小（服务端上限 100；见 issues/query.ts 的 ONEDEV_MAX_PAGE_SIZE）。
 * 常量与循环的唯一家是 `runtime/paging.ts`：UDS 客户端 import 同一份，这里只做再导出
 * （既有 import 面保持不动）。 */
export { PAGE_SIZE };

export class DirectOneDevClient implements OneDevClientContract {
	readonly server: string;
	readonly accountName: string;
	/** The PAT, held only for the Basic password position and output masking. */
	private readonly credential: string;
	private meCache: User | null = null;
	/**
	 * me 缓存的**写入时刻**（epoch ms；null = 本代从未写过缓存）。
	 *
	 * W6 doctor 的"缓存年龄"唯一事实源：缓存不设 TTL（决议 #167 §4），所以年龄只能由
	 * "什么时候写进来的"回答，不能由任何推测/配置值回答。
	 */
	private meCacheAt: number | null = null;
	/** 计量句柄（进程级事实的 per-account 视图；持有建连观测的引用计数）。 */
	private readonly metrics: ClientMetrics;
	/**
	 * 可选传输端口（pi-onedev#174）。**Direct 路径不传** ⇒ 仍用宿主全局 fetch（裁决 A：
	 * 不改宿主 dispatcher）；daemon 的每一代注入一份 scoped 池，于是限流/重试/真实建连
	 * 归该代所有。
	 */
	private readonly transport: HttpTransport | undefined;
	/** me 的 single-flight（按本客户端实例 = 按账号代际合并）。 */
	private readonly meFlight: SingleFlight<User>;

	constructor(account: ResolvedAccount, transport?: HttpTransport) {
		// 🔴 运行时构造计数（pi-onedev#175 轮 7）：任何形态的 Direct 构造都在这里经过，
		// 于是"业务用例不得直接构造 Direct"的判据不再依赖拼写。见 runtime/direct-construction-census.ts。
		noteDirectConstruction();
		let parsed: URL;
		try {
			parsed = new URL(account.server);
		} catch {
			// 🔴 phase "config" 的**唯一生产者**（pi-onedev#171 轮 2 / P2-1）：
			// 文案逐字不变，只是不再是裸 Error——否则 W6 doctor 分不出"配置写坏了"
			// 与"网络不通"，只能给一句 UNKNOWN。零网络 ⇒ attempts: 0。
			const message = `pi-onedev: account "${account.name}" has an invalid server URL`;
			throw new OneDevError(message, undefined, false, { cause: configInvalidCause(message) });
		}
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			const message = `pi-onedev: account "${account.name}" server must be http(s), got "${parsed.protocol}"`;
			throw new OneDevError(message, undefined, false, { cause: configInvalidCause(message) });
		}
		this.server = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
		this.accountName = account.login ?? account.name;
		this.credential = account.token;
		this.transport = transport;
		this.metrics = acquireClientMetrics(this.server, this.accountName);
		this.meFlight = createSingleFlight<User>((signal) => this.loadMe(signal), {
			onAbort: (reason) => this.abortedMe(reason),
		});
	}

	/** Base64 user:password pair for HTTP Basic (username arbitrary per OneDev). */
	private basicValue(): string {
		return Buffer.from(`${this.accountName}:${this.credential}`, "utf8").toString("base64");
	}

	private headers(withBody: boolean, contentType?: string): Record<string, string> {
		const h: Record<string, string> = {};
		h.authorization = `Basic ${this.basicValue()}`;
		if (contentType) h["content-type"] = contentType;
		else if (withBody) h["content-type"] = "application/json";
		return h;
	}

	/** Mask any occurrence of the credential inside arbitrary text. */
	mask(text: string): string {
		// 凭证脱敏（无长度地板，轮 3 / W-2）：短 token 同样是凭证。
		return sanitizeCredential(text, [this.credential]);
	}

	async request(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<unknown> {
		if (typeof opts.body === "string") assertCleanStringBody(opts.body);
		const requestUrl = buildApiUrl(this.server, path, opts.query);
		const payload = opts.body === undefined ? undefined : encodeRequestBody(opts.body);
		const headers = this.headers(opts.body !== undefined, opts.contentType);
		const started = performance.now();
		let res: TransportResponse;
		try {
			// 🔴 取消链的**终点**（pi-onedev#172 轮 2 / P1-1）：契约里的 `RequestOptions.signal`
			// 必须真的交给传输层。轮 1 把 signal 写进契约与注释却漏了这一行，于是 UDS 的
			// `cancel{requestId}` 到 AbortController 就断了，取消在 HTTP 层根本不存在。
			// 未传 signal 的调用方行为完全不变（字段为 undefined 时 fetch 语义等同不传）。
			//
			// pi-onedev#174：有无 transport 只差**谁来发**（宿主 fetch / 该代的 scoped 池），
			// 请求形状、路径护栏、错误归一与脱敏都是同一份——Direct 与 daemon 不会分裂成两套。
			const init: TransportInit = {
				method,
				headers,
				...(payload === undefined ? {} : { body: payload }),
				signal: opts.signal,
			};
			res = this.transport
				? await this.transport.fetch(requestUrl, init)
				: asTransportResponse(
						await fetch(requestUrl, {
							method,
							headers,
							body: payload === undefined ? undefined : asFetchBody(payload),
							signal: opts.signal,
						})
					);
		} catch (err) {
			// 真实调用点记账：这次传输**尝试**发生了（无论成功与否，都是一次上游尝试）。
			this.metrics.recordRequest(method, performance.now() - started);
			// 🔴 结构化病因：解开 / 保留 cause 链后再脱敏（病因消息同样不许含 token）。
			// 池已归因的失败（RUNTIME_BUSY、重试耗尽）保留自己的 attempts；裸 fetch 失败记 1。
			throw wrapTransportFailure(err, {
				method,
				url: requestUrl,
				mask: (text) => this.mask(text),
			});
		}
		this.metrics.recordRequest(method, performance.now() - started);
		const attempts = attemptsOf(res);
		const skipBody = opts.binary === true || opts.statusStream !== undefined;
		const text = skipBody ? "" : await res.text();
		if (!res.ok) {
			// Binary/status-stream endpoints may still answer errors with a plain-text body.
			const errSnippet = this.mask(skipBody && text === "" ? await res.text() : text)
				.replace(/\s+/g, " ")
				.slice(0, 300);
			const snippet = errSnippet || res.statusText;
			// 有响应 ⇒ 病因恒为 response/HTTP_STATUS（不是网络故障，别混为一谈）。
			// attempts 是**真实**尝试数（GET 有界重试时会 >1，写请求恒 1）。
			const statusCause = httpStatusCause(res.status, snippet, {
				attempts,
				redact: (text) => this.mask(text),
			});
			if (res.status === 401)
				throw new OneDevError(
					`HTTP 401: unauthorized — PAT missing/expired or wrong account ("${this.accountName}" @ ${this.server}). ${snippet}`,
					401,
					false,
					{ cause: statusCause }
				);
			throw new OneDevError(`HTTP ${res.status}: ${snippet}`, res.status, false, {
				cause: statusCause,
			});
		}
		if (opts.binary) return res.arrayBuffer();
		if (opts.statusStream !== undefined) {
			try {
				return await readStatusFrames(res, opts.statusStream);
			} catch (err) {
				throw wrapTransportFailure(err, {
					method,
					url: requestUrl,
					mask: (value) => this.mask(value),
				});
			}
		}
		if (!text || text.length === 0) return undefined;
		try {
			return JSON.parse(text) as unknown;
		} catch {
			// Some endpoints return a bare scalar (e.g. new entity id).
			return text.trim();
		}
	}

	/**
	 * 站点文件落盘下载（pi-onedev#192）：Direct 路径自带 PAT，直接抓 `/~downloads/...`。
	 *
	 * 判据与 daemon 共用：路径白名单来自 runtime/download-path.ts，落盘/限额/sha256 来自
	 * runtime/site-download.ts（daemon 侧 handler 调的是同一个函数）。
	 */
	async downloadSitePath(sitePath: string, options: ReadOptions = {}): Promise<SiteDownloadResult> {
		// 早失败：路径白名单在**任何物理动作之前**（与 daemon 入站校验同一份实现）。
		const safePath = assertSafeDownloadPath(sitePath);
		const started = performance.now();
		try {
			return await downloadSiteFile({
				server: this.server,
				sitePath: safePath,
				// 凭证仍在 Direct 客户端手里：站点路径下载与 /~api 请求同一把 Basic 头。
				headers: this.headers(false),
				...(this.transport === undefined ? {} : { transport: this.transport }),
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
		} finally {
			// 这是一次真实上游请求：计量必须入账（doctor 的 requests 面不因通道不同而漏计）。
			this.metrics.recordRequest("GET", performance.now() - started);
		}
	}

	get<T = unknown>(path: string, query?: Query, options: ReadOptions = {}): Promise<T> {
		return this.request("GET", path, {
			query,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		}) as Promise<T>;
	}

	post(path: string, body?: unknown, query?: Query): Promise<unknown> {
		return this.request("POST", path, { body, query });
	}

	put(path: string, body?: unknown): Promise<unknown> {
		return this.request("PUT", path, { body });
	}

	del(path: string): Promise<unknown> {
		return this.request("DELETE", path, {});
	}

	/**
	 * Page through a collection endpoint (`offset`/`count` are mandatory there) and
	 * report **completeness facts** (pi-onedev#112) so callers can build the
	 * `{returned, truncated, nextOffset}` envelope without re-deriving them.
	 *
	 * `exhausted` is a **fact about what we observed**: true ⇔ a short/empty batch
	 * proved there is nothing after it. It is deliberately *not* named `truncated`:
	 * "didn't prove exhaustion" and "there is more" are different claims, and only
	 * `listCompleteness` is allowed to turn the fact into the response field.
	 *
	 * 🔴 pi-onedev#172：循环本体已抽到 `runtime/paging.ts` 的 `pagedThrough`，
	 * Direct 与 UDS 共用同一份终止判据（UDS 侧只实现"取一页"）。
	 */
	async getPagedResult<T>(
		path: string,
		query: Query = {},
		limit?: number,
		options: ReadOptions = {}
	): Promise<PagedResult<T>> {
		const start = typeof query.offset === "number" ? query.offset : 0;
		const signal = options.signal;
		// 🔴 每页请求也带 signal（P2-1）：取消发生在**页内**时能打断在途 fetch，而不是
		// 只靠页间检查「下次不要再发」。两条路径共用同一个 signal，不另建控制器。
		// 页请求仍走 `get`（不是拆封到 `request`）：`get` 是既有守卫挂 stub 的唯一入口，
		// 措过它直接发 request 会让那些 stub 静默失效（假绿）。
		const fetchPage = async (offset: number, count: number): Promise<T[]> =>
			this.get<T[]>(path, { ...query, offset, count }, options);
		return pagedThrough<T>(fetchPage, {
			start,
			limit,
			pageSize: PAGE_SIZE,
			...(signal === undefined ? {} : { signal }),
		});
	}

	/**
	 * Bare-array form of {@link getPagedResult} (kept for the call sites that only
	 * need the rows: ready/拓扑/项目列表).
	 */
	async getPaged<T>(
		path: string,
		query: Query = {},
		limit?: number,
		options: ReadOptions = {}
	): Promise<T[]> {
		return (await this.getPagedResult<T>(path, query, limit, options)).items;
	}

	/**
	 * Current authenticated user (cached).
	 *
	 * 🔴 `signal`（pi-onedev#172 轮 2 / P1-1）：未命中的那一次上游身份请求必须可被取消，
	 * 而且取消要**落到 fetch**（与 request 同一条路），不是只把本地 promise reject 掉。
	 */
	async me(signal?: AbortSignal): Promise<User> {
		if (this.meCache) {
			// 缓存命中是**另一本账**：命中不能冒充一次上游身份请求。
			this.metrics.recordMeCacheHit();
			return this.meCache;
		}
		// 🔴 pi-onedev#174：**先 single-flight，再消耗 HTTP 配额**（决议 #168 §1/§3）。
		// 同一代的 N 个并发订阅者合并成一次上游请求；成功只写本代缓存，失败不缓存。
		return this.meFlight.call(signal);
	}

	/**
	 * 共享上游那一次身份请求（**每代至多一次在飞**）。
	 *
	 * 🔴 尝试 vs 成功分开记（pi-onedev#171 轮 2 / P2-5）：失败 ⇒ attempts 涨而 ok 不涨、
	 * cacheHits 不动——「失败不缓存」必须能被计数区分。记账点在共享执行体里，所以 N 个
	 * 订阅者共享同一次尝试（不是每人记一次）。
	 *
	 * 🔴 用**实例箭头字段**而不是原型方法：契约守卫
	 * （test/runtime-contract.test.ts）钉住「原型方法集合 == 契约方法集合」，私有实现细节
	 * 不该出现在原型面上；写成方法会让那条守卫因为一个内部 helper 而红。
	 */
	private readonly loadMe = async (signal: AbortSignal): Promise<User> => {
		this.metrics.recordMeAttempt();
		// `request` 的返回类型是 unknown（wire 面）；身份端点的形状由调用方收窄（与 get<User> 同）。
		const u = (await this.request("GET", "/users/me", { signal })) as User;
		this.meCache = u;
		// 成功才写缓存 ⇒ 同时记写入时刻（失败不缓存，年龄也就不会刷新）。
		this.meCacheAt = Date.now();
		this.metrics.recordMeOk();
		return u;
	};

	/** 单个订阅者取消：只影响它自己（共享上游是否取消由订阅计数决定，见 me-flight.ts）。 */
	private readonly abortedMe = (reason: unknown): OneDevError => {
		void reason;
		const message = this.mask("request cancelled: me subscription aborted");
		return new OneDevError(message, undefined, false, {
			cause: {
				code: "CANCELLED",
				phase: "request",
				message,
				attempts: 0,
			},
		});
	};

	/**
	 * 本账号的计量快照（进程级事实的 per-account 视图；JSON 可序列化）。
	 *
	 * pi-onedev#174：有 scoped 池时，队列三值（waiting/maxWaiting/waitMsTotal）与真实建连
	 * 归**本代**，不再是"进程级恒 0"。没有池（Direct 路径）时形状与 W1 完全一致。
	 */
	metricsSnapshot(): ClientMetricsSnapshot {
		const base = this.metrics.snapshot();
		const pool = this.transport?.stats();
		if (pool === undefined) return base;
		return {
			...base,
			queue: { waiting: pool.waiting, maxWaiting: pool.maxWaiting, waitMsTotal: pool.waitMsTotal },
			pool,
		};
	}

	/**
	 * me 缓存的写入时刻（null = 没有缓存）。
	 *
	 * 🔴 用**实例箭头字段**而不是原型方法：契约守卫
	 * （test/runtime-contract.test.ts）钉住「原型方法集合 == 契约方法集合 + 已登记的内部
	 * 成员」，把一个观测用的小读取器长在原型面上会让那条守卫为一个内部细节而红。
	 */
	readonly meCacheStamp = (): number | null => (this.meCache === null ? null : this.meCacheAt);

	/**
	 * 释放进程级计量订阅（引用计数 -1，归零即真的退订 diagnostics）。
	 * 契约成员之外的生命周期方法：UDS 客户端不需要它，故不进 OneDevClientContract。
	 */
	dispose(): void {
		this.metrics.dispose();
	}
}

/**
 * 业务侧唯一可见的「客户端」类型 = **契约**（不是实现类）。
 * 于是 30+ 模块的 `cli: OneDevClient` 在类型上真的指向端口，W2 只要满足契约即可接入。
 */
export type OneDevClient = OneDevClientContract;
