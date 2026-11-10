/**
 * Wire 成形层（pi-onedev#171 从 `src/client.ts` 抽出）：请求路径护栏、正文编码与
 * Basic 头之外的一切**纯函数**。
 *
 * 抽出的理由：这些函数的判据（`SAFE_PATH_RE`、二次编码护栏、二进制直通）是
 * **跨实现共享的安全面**——W2 的 UDS 客户端在 daemon 侧仍要执行同一套护栏，
 * 若它们长在 Direct 实现类里，就只能复制一份（复制即分裂）。
 *
 * 🔴 兼容红线：**报错文案逐字不变**。`test/wire-hygiene.test.ts` 钉住
 * `blocked corrupted string body`，`errors.ts` 的翻译层钉住
 * `blocked unsafe API path` / `blocked outbound URL: origin mismatch`。
 */

import type { Query } from "./contract.js";
import { OneDevError } from "./error.js";

/** Path segments we ever build: alnum, dash, dot, underscore, tilde, slash, percent. */
const SAFE_PATH_RE = /^\/[A-Za-z0-9\-._~/%]*$/;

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
export function asFetchBody(payload: string | Uint8Array): BodyInit {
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

export function assertCleanStringBody(body: string): void {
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

/**
 * 构造 `server + /~api + path[?query]`，并在两处拦下越界：
 *   1. 路径只能是安全字符集里的相对路径（`..` 一律拒）；
 *   2. 最终 URL 的 origin 必须与配置的 server 一致（纵深防御）。
 *
 * 这是**唯一**的 URL 拼装点：任何业务模块都不能自己拼 URL（否则护栏有旁路）。
 */
export function assertSafeApiPath(path: string): string {
	const rel = path.startsWith("/") ? path : `/${path}`;
	if (!SAFE_PATH_RE.test(rel) || rel.includes(".."))
		throw new OneDevError(`blocked unsafe API path: ${JSON.stringify(rel.slice(0, 80))}`);
	return rel;
}

export function buildApiUrl(server: string, path: string, query?: Query): string {
	// 🔴 唯一路径判据（pi-onedev#172 起 UDS 入站白名单也必须走这里）：不在别处复制字符集。
	const rel = assertSafeApiPath(path);
	const base = `${server}/~api${rel}`;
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
		parsedBase = new URL(server);
	} catch {
		throw new OneDevError("blocked outbound URL: unparseable URL");
	}
	if (parsedFull.origin !== parsedBase.origin)
		throw new OneDevError("blocked outbound URL: origin mismatch");
	return full;
}

/** 通用文本脱敏的长度地板：短串到处替换会把普通词打碎（"ab" ⇒ "***solute"）。 */
const GENERIC_MIN_SECRET_LENGTH = 8;

/** Replace every occurrence of each secret with ***（通用文本：≥8 字符才替换）。 */
export function sanitize(text: string, secrets: readonly string[]): string {
	return maskSecret(text, secrets, GENERIC_MIN_SECRET_LENGTH);
}

/**
 * 凭证脱敏（**没有长度地板**，轮 3 / W-2）。
 *
 * 为什么必须与通用文本分开：`sanitize` 的 8 字符地板是为了不把普通词打碎，但**凭证不是普通
 * 文本** —— 一个 4 字符的 token 漏脱敏就是泄漏。轮 2 只有 `sanitize` 一条路，于是所有凭证
 * 调用点（daemon 日志、runtime 错误脱敏、客户端 mask）都继承了这个地板；强制泄漏用例当时用的
 * 是长 token，正好测不到短凭证那一半。判据只有一份（`maskSecret`），两种输入各一条入口。
 */
export function sanitizeCredential(text: string, secrets: readonly string[]): string {
	return maskSecret(text, secrets, 1);
}

/** 唯一替换实现：`minLength` 决定"多短的秘密值得替换"（空串永不参与）。 */
function maskSecret(text: string, secrets: readonly string[], minLength: number): string {
	let out = text;
	for (const s of secrets) {
		if (s.length >= minLength && s.length > 0) out = out.split(s).join("***");
	}
	return out;
}
