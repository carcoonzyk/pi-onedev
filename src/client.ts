/**
 * HTTP layer for the OneDev REST API (~api).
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
 */

import { type ListCompleteness, listCompleteness } from "./list-envelope.js";
import type { ResolvedAccount, User } from "./types.js";

/** 一次分页拉取的结果 + 完整性事实（pi-onedev#112）。 */
export interface PagedResult<T> {
	items: T[];
	/** 分页器**观察到**的取尽事实（短页/空页）；
	 * "没证明取尽" ≠ "还有"，转成响应字段只能走 {@link listCompleteness}。 */
	exhausted: boolean;
	completeness: ListCompleteness;
}

/**
 * Stable machine-readable error classification (wayfinder vNext contract).
 * Surfaced in every tool-layer error envelope so callers can branch without
 * parsing Chinese prose:
 * - AUTH / NOT_FOUND / VALIDATION / STATE_TRANSITION / CONFLICT / UPSTREAM map
 *   from HTTP status (see errors.ts errorCodeFromStatus)
 * - REF_AMBIGUOUS: bare/ambiguous issue ref cannot be uniquely located
 * - WIRE_HYGIENE: request body rejected client-side (corruption guard, B)
 * - UNKNOWN: everything else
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
	| "UNKNOWN";

export class OneDevError extends Error {
	readonly status: number | undefined;
	/** R2 #14: true when `message` is already foolproof-translated — batch paths must not run translateError again. */
	readonly translated: boolean;
	/** vNext: machine-readable classification (optional; derived from status at envelope time when absent). */
	readonly code?: ErrorCode;
	/** vNext: actionable follow-up hint, surfaced alongside message in tool envelopes. */
	readonly hint?: string;

	constructor(
		message: string,
		status?: number,
		translated = false,
		opts?: { code?: ErrorCode; hint?: string }
	) {
		super(message);
		this.name = "OneDevError";
		this.status = status;
		this.translated = translated;
		this.code = opts?.code;
		this.hint = opts?.hint;
	}
}

/**
 * Encode a request body for the wire.
 *
 * Scalar endpoints (POST /issues/{id}/title|/description) store the request
 * body VERBATIM — JSON.stringify-ing a string would double-encode it (literal
 * \\n sequences plus wrapping quotes corrupted stored markdown; wayfinder wf-G1).
 * String bodies therefore go out as-is; object bodies are JSON-encoded.
 */
export function encodeRequestBody(body: unknown): string | Uint8Array {
	if (typeof body === "string") return body;
	// 二进制端点（附件上传）：原始字节**直通**，绝不 JSON/base64 包装。
	if (body instanceof Uint8Array) return body;
	return JSON.stringify(body);
}

/**
 * 字节体 → fetch 的 `BodyInit`（**仅类型桥接，不做任何编码转换**）。
 * lib 的 `BodyInit` 联合要求 `Uint8Array<ArrayBuffer>`，而 Node 的 `Buffer` 是
 * `Uint8Array<ArrayBufferLike>`（成员含 SharedArrayBuffer）——运行时完全合法。
 */
function asFetchBody(payload: string | Uint8Array): BodyInit {
	// SAFETY: fetch 在运行时接受 Uint8Array 作请求体；此处只桥接 lib 类型，字节不变。
	return payload as unknown as BodyInit;
}

/**
 * B (vNext): reject string bodies shaped like double-encoded JSON.
 *
 * The wf-G1 corruption incident stored literal `\n` sequences plus wrapping
 * quotes on scalar endpoints. Text-hygiene fixes the common escape forms
 * upstream; a body that STILL starts with a quote AND carries a literal
 * backslash-n sequence downstream of that is treated as re-corrupted wire
 * input and refused before it can reach the server.
 */
const DOUBLE_ENCODED_BODY_RE = /^\s*"/;

function assertCleanStringBody(body: string): void {
	if (DOUBLE_ENCODED_BODY_RE.test(body) && body.includes("\\n")) {
		throw new OneDevError(
			"blocked corrupted string body: double-encoded JSON shape detected",
			undefined,
			true,
			{
				code: "WIRE_HYGIENE",
				hint: "字符串体疑似二次 JSON 编码（历史腐蚀形态），已拒发；请检查调用方是否重复序列化",
			}
		);
	}
}

/** Replace every occurrence of each secret with ***. */
export function sanitize(text: string, secrets: string[]): string {
	let out = text;
	for (const s of secrets) {
		if (s.length >= 8) out = out.split(s).join("***");
	}
	return out;
}

export interface RequestOptions {
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	/** Return the body as ArrayBuffer instead of decoded text (binary endpoints, e.g. build log streams). */
	binary?: boolean;
	/**
	 * 覆盖请求 `content-type`。默认 `application/json`（仅当有 body 时）。
	 * 需要精确头的端点必须显式给：附件上传是 `application/octet-stream`
	 * （`IssueResource.uploadAttachment` 的 `@Consumes`，发 json 会 415）。
	 */
	contentType?: string;
}

export const PAGE_SIZE = 100;

/** Path segments we ever build: alnum, dash, dot, underscore, tilde, slash, percent. */
const SAFE_PATH_RE = /^\/[A-Za-z0-9\-._~/%]*$/;

export class OneDevClient {
	readonly server: string;
	readonly accountName: string;
	/** The PAT, held only for the Basic password position and output masking. */
	private readonly credential: string;
	private meCache: User | null = null;

	constructor(account: ResolvedAccount) {
		let parsed: URL;
		try {
			parsed = new URL(account.server);
		} catch {
			throw new Error(`pi-onedev: account "${account.name}" has an invalid server URL`);
		}
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
			throw new Error(
				`pi-onedev: account "${account.name}" server must be http(s), got "${parsed.protocol}"`
			);
		this.server = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
		this.accountName = account.login ?? account.name;
		this.credential = account.token;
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
		return sanitize(text, [this.credential]);
	}

	private url(path: string, query?: Record<string, string | number | undefined>): string {
		const rel = path.startsWith("/") ? path : `/${path}`;
		if (!SAFE_PATH_RE.test(rel) || rel.includes(".."))
			throw new OneDevError(`blocked unsafe API path: ${JSON.stringify(rel.slice(0, 80))}`);
		const base = `${this.server}/~api${rel}`;
		if (!query || Object.keys(query).length === 0) return base;
		const sp = new URLSearchParams();
		for (const [k, v] of Object.entries(query)) {
			if (v !== undefined) sp.set(k, String(v));
		}
		const full = `${base}?${sp.toString()}`;
		// Defense in depth: final URL must stay on the configured origin.
		let parsedFull: URL;
		let parsedBase: URL;
		try {
			parsedFull = new URL(full);
			parsedBase = new URL(this.server);
		} catch {
			throw new OneDevError("blocked outbound URL: unparseable URL");
		}
		if (parsedFull.origin !== parsedBase.origin)
			throw new OneDevError("blocked outbound URL: origin mismatch");
		return full;
	}

	async request(method: string, path: string, opts: RequestOptions = {}): Promise<unknown> {
		if (typeof opts.body === "string") assertCleanStringBody(opts.body);
		const requestUrl = this.url(path, opts.query);
		const payload = opts.body === undefined ? undefined : asFetchBody(encodeRequestBody(opts.body));
		let res: Response;
		try {
			res = await fetch(requestUrl, {
				method,
				headers: this.headers(opts.body !== undefined, opts.contentType),
				body: payload,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new OneDevError(this.mask(`request failed (${method} ${requestUrl}): ${msg}`));
		}
		const text = opts.binary ? "" : await res.text();
		if (!res.ok) {
			// Binary endpoints may still answer errors with a plain-text body.
			const errSnippet = this.mask(opts.binary && text === "" ? await res.text() : text)
				.replace(/\s+/g, " ")
				.slice(0, 300);
			const snippet = errSnippet || res.statusText;
			if (res.status === 401)
				throw new OneDevError(
					`HTTP 401: unauthorized — PAT missing/expired or wrong account ("${this.accountName}" @ ${this.server}). ${snippet}`,
					401
				);
			throw new OneDevError(`HTTP ${res.status}: ${snippet}`, res.status);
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

	get<T = unknown>(path: string, query?: Record<string, string | number | undefined>): Promise<T> {
		return this.request("GET", path, { query }) as Promise<T>;
	}

	post(
		path: string,
		body?: unknown,
		query?: Record<string, string | number | undefined>
	): Promise<unknown> {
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
	 * {@link listCompleteness} is allowed to turn the fact into the response field.
	 */
	async getPagedResult<T>(
		path: string,
		query: Record<string, string | number | undefined> = {},
		limit?: number
	): Promise<PagedResult<T>> {
		const out: T[] = [];
		let offset = typeof query.offset === "number" ? query.offset : 0;
		const start = offset;
		const max = typeof limit === "number" ? limit : Number.POSITIVE_INFINITY;
		let exhausted = false;
		while (out.length < max) {
			const count = Math.min(PAGE_SIZE, max - out.length);
			const batch = await this.get<T[]>(path, { ...query, offset, count });
			if (!Array.isArray(batch) || batch.length === 0) {
				exhausted = true;
				break;
			}
			out.push(...batch);
			offset += batch.length;
			// 🔴 反向约束（pi-onedev#112；`#97` 勘误已撤回“满页被钳制”的错误结论）：
			// `batch.length < count` ⇔ **最后一页不满** ⇔ 服务端已经没有更多了。这是**正确**的
			// 终止判据，**不是**截断缺陷：不要为了“取多一次”把它改成总是再问一页。
			if (batch.length < count) {
				exhausted = true;
				break;
			}
		}
		const items = out.length > max ? out.slice(0, max) : out;
		return {
			items,
			exhausted,
			completeness: listCompleteness({ start, returned: items.length, exhausted }),
		};
	}

	/**
	 * Bare-array form of {@link getPagedResult} (kept for the call sites that only
	 * need the rows: ready/拓扑/项目列表).
	 */
	async getPaged<T>(
		path: string,
		query: Record<string, string | number | undefined> = {},
		limit?: number
	): Promise<T[]> {
		return (await this.getPagedResult<T>(path, query, limit)).items;
	}

	/** Current authenticated user (cached). */
	async me(): Promise<User> {
		if (this.meCache) return this.meCache;
		const u = await this.get<User>("/users/me");
		this.meCache = u;
		return u;
	}
}
