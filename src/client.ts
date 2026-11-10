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
} from "./runtime/contract.js";
import { OneDevError } from "./runtime/error.js";
import { classifyTransportCause, configInvalidCause, httpStatusCause } from "./runtime/failure.js";
import { assertCleanStringBody } from "./runtime/http-wire.js";
import { buildApiUrl } from "./runtime/http-wire.js";
import { asFetchBody, encodeRequestBody } from "./runtime/http-wire.js";
import { sanitize, sanitizeCredential } from "./runtime/http-wire.js";
import { type ClientMetrics, acquireClientMetrics } from "./runtime/metrics.js";
import { PAGE_SIZE, pagedThrough } from "./runtime/paging.js";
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
	/** 计量句柄（进程级事实的 per-account 视图；持有建连观测的引用计数）。 */
	private readonly metrics: ClientMetrics;

	constructor(account: ResolvedAccount) {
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
		this.metrics = acquireClientMetrics(this.server, this.accountName);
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
		const payload = opts.body === undefined ? undefined : asFetchBody(encodeRequestBody(opts.body));
		const started = performance.now();
		let res: Response;
		try {
			res = await fetch(requestUrl, {
				method,
				headers: this.headers(opts.body !== undefined, opts.contentType),
				body: payload,
				// 🔴 取消链的**终点**（pi-onedev#172 轮 2 / P1-1）：契约里的 `RequestOptions.signal`
				// 必须真的交给 fetch。轮 1 把 signal 写进契约与注释却漏了这一行，于是 UDS 的
				// `cancel{requestId}` 到 AbortController 就断了，取消在 HTTP 层根本不存在，
				// 而且没有任何用例会发现（当时的取消用例只到自建替身 handler）。
				// 未传 signal 的调用方行为完全不变（字段为 undefined 时 fetch 语义等同不传）。
				signal: opts.signal,
			});
		} catch (err) {
			// 真实调用点记账：这次传输**尝试**发生了（无论成功与否，都是一次上游尝试）。
			this.metrics.recordRequest(method, performance.now() - started);
			const msg = err instanceof Error ? err.message : String(err);
			// 🔴 结构化病因：解开 fetch 的 cause 链后再脱敏（病因消息同样不许含 token）。
			// attempts 恒为 1 = 本轮真的只尝试了一次（没有重试，W4 才引入有界重试）。
			const cause = classifyTransportCause(err, {
				attempts: 1,
				redact: (text) => this.mask(text),
			});
			throw new OneDevError(
				this.mask(`request failed (${method} ${requestUrl}): ${msg}`),
				undefined,
				false,
				{ cause }
			);
		}
		this.metrics.recordRequest(method, performance.now() - started);
		const text = opts.binary ? "" : await res.text();
		if (!res.ok) {
			// Binary endpoints may still answer errors with a plain-text body.
			const errSnippet = this.mask(opts.binary && text === "" ? await res.text() : text)
				.replace(/\s+/g, " ")
				.slice(0, 300);
			const snippet = errSnippet || res.statusText;
			// 有响应 ⇒ 病因恒为 response/HTTP_STATUS（不是网络故障，别混为一谈）。
			const statusCause = httpStatusCause(res.status, snippet, {
				attempts: 1,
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
		if (!text || text.length === 0) return undefined;
		try {
			return JSON.parse(text) as unknown;
		} catch {
			// Some endpoints return a bare scalar (e.g. new entity id).
			return text.trim();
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
		// 🔴 尝试 vs 成功分开记（pi-onedev#171 轮 2 / P2-5）：轮 1 只在 await 之前自增
		// 一个计数，于是它计的是"尝试"，W4 验收项「失败不缓存」无法用它区分
		// （失败也会 +1）。现在：失败 ⇒ attempts 涨而 ok 不涨、cacheHits 不动。
		this.metrics.recordMeAttempt();
		// `request` 的返回类型是 unknown（wire 面）；身份端点的形状由调用方收窄（与 get<User> 同）。
		const u = (await this.request(
			"GET",
			"/users/me",
			signal === undefined ? {} : { signal }
		)) as User;
		this.meCache = u;
		this.metrics.recordMeOk();
		return u;
	}

	/** 本账号的计量快照（进程级事实的 per-account 视图；JSON 可序列化）。 */
	metricsSnapshot(): ClientMetricsSnapshot {
		return this.metrics.snapshot();
	}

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
