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

import type { ResolvedAccount, User } from "./types.js";

export class OneDevError extends Error {
	readonly status: number | undefined;
	/** R2 #14: true when `message` is already foolproof-translated — batch paths must not run translateError again. */
	readonly translated: boolean;

	constructor(message: string, status?: number, translated = false) {
		super(message);
		this.name = "OneDevError";
		this.status = status;
		this.translated = translated;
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
}

const PAGE_SIZE = 100;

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

	private headers(withJson: boolean): Record<string, string> {
		const h: Record<string, string> = {};
		h.authorization = `Basic ${this.basicValue()}`;
		if (withJson) h["content-type"] = "application/json";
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
		const requestUrl = this.url(path, opts.query);
		let res: Response;
		try {
			res = await fetch(requestUrl, {
				method,
				headers: this.headers(opts.body !== undefined),
				body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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
	 * Page through a collection endpoint (`offset`/`count` are mandatory there).
	 * Stops at a short batch or once `limit` items were collected.
	 */
	async getPaged<T>(
		path: string,
		query: Record<string, string | number | undefined> = {},
		limit = PAGE_SIZE
	): Promise<T[]> {
		const out: T[] = [];
		let offset = 0;
		while (out.length < limit) {
			const count = Math.min(PAGE_SIZE, limit - out.length);
			const batch = await this.get<T[]>(path, { ...query, offset, count });
			if (!Array.isArray(batch) || batch.length === 0) break;
			out.push(...batch);
			offset += batch.length;
			if (batch.length < count) break;
		}
		return out;
	}

	/** Current authenticated user (cached). */
	async me(): Promise<User> {
		if (this.meCache) return this.meCache;
		const u = await this.get<User>("/users/me");
		this.meCache = u;
		return u;
	}
}
