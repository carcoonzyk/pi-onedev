/**
 * 入站白名单校验（pi-onedev#172）。
 *
 * 判据是**白名单**而不是黑名单：每个 op 只允许列出的 payload 字段，任何未知字段
 * （headers / authorization / url / 任意未来字段）一律 PROTOCOL_VIOLATION。理由：
 * 黑名单只能拦住"你想得到的旁路"，而"调用方塞了一个 Authorization 头"恰恰是
 * 本票要禁止的"带凭证代理"形态。
 *
 * 🔴 秘密纪律：错误消息只点名**字段名**（截断），绝不回显字段值。路径判据复用
 * runtime/http-wire.ts 的 assertSafeApiPath（唯一字符集正则），本文件不写第二份。
 * 🔴 二进制纪律：bodyBase64 在**校验阶段**就解码并检查 8 MiB 上限，handler 收到的是
 * Uint8Array——于是"服务端也拒超限"发生在任何业务代码之前。
 */
import * as path from "node:path";
import type { Query } from "../runtime/contract.js";
import { parseDownloadPath } from "../runtime/download-path.js";
import type { OneDevError } from "../runtime/error.js";
import { assertSafeApiPath } from "../runtime/http-wire.js";
import { decodeBase64Binary } from "./binary.js";
import { type StructuredError, normalizeWireCode, protocolError } from "./errors.js";
import { PROTOCOL_MAJOR, type ProtocolLimits, defaultLimits } from "./limits.js";
import {
	type AccountDescriptor,
	OPS,
	type Op,
	type RequestSpec,
	type ResponseFrame,
	type ValidatedCall,
} from "./messages.js";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function violation(detail: string): OneDevError {
	return protocolError("PROTOCOL_VIOLATION", `protocol violation: ${detail}`);
}

const PAYLOAD_KEYS: Record<Op, readonly string[]> = {
	hello: ["clientVersion"],
	"session.describe": ["account"],
	me: ["account"],
	request: [
		"account",
		"method",
		"path",
		"query",
		"body",
		"bodyBase64",
		"contentType",
		"binary",
		"statusStream",
	],
	// 站点路径落盘下载：**只**允许 account + path（url/headers 之类一律白名单拒绝）。
	download: ["account", "path"],
	cancel: ["requestId"],
	"session.invalidate": ["account"],
	"runtime.status": [],
};

const ACCOUNT_KEYS = ["configPath", "selection", "server", "login", "credential", "envMaterial"];
const CREDENTIAL_KEYS = ["kind", "vaultKey"];
const SELECTION_KINDS = ["explicit", "env", "default"];
/** 原型污染键：query 的键来自对端，直接赋值会改原型链。 */
const UNSAFE_KEYS = ["__proto__", "constructor", "prototype"];

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0)
		throw violation(`${field} must be a non-empty string`);
	return value;
}

/** 白名单：只点名未知**字段名**（截断 32 字符），永不回显字段值。 */
function assertKeys(payload: Json, allowed: readonly string[], scope: string): void {
	for (const key of Object.keys(payload)) {
		if (allowed.includes(key)) continue;
		throw violation(`${scope} does not allow ${JSON.stringify(key.slice(0, 32))}`);
	}
}

function validateQuery(value: unknown): Query | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw violation("request.query must be an object");
	const out: Query = {};
	for (const [key, raw] of Object.entries(value)) {
		if (UNSAFE_KEYS.includes(key)) throw violation("request.query contains an unsafe key");
		if (typeof raw !== "string" && typeof raw !== "number")
			throw violation(
				`request.query values must be string|number (key ${JSON.stringify(key.slice(0, 32))})`
			);
		out[key] = raw;
	}
	return out;
}

function validateAccount(value: unknown): AccountDescriptor {
	if (!isRecord(value)) throw violation("payload.account must be an object");
	assertKeys(value, ACCOUNT_KEYS, "payload.account");
	const configPath = requireString(value.configPath, "account.configPath");
	if (!path.isAbsolute(configPath)) throw violation("account.configPath must be absolute");
	if (!isRecord(value.selection)) throw violation("account.selection must be an object");
	assertKeys(value.selection, ["kind", "accountName"], "account.selection");
	const kind = value.selection.kind;
	if (typeof kind !== "string" || !SELECTION_KINDS.includes(kind))
		throw violation("account.selection.kind must be explicit|env|default");
	const accountName = requireString(value.selection.accountName, "account.selection.accountName");
	const server = requireString(value.server, "account.server");
	let parsed: URL;
	try {
		parsed = new URL(server);
	} catch {
		throw violation("account.server must be an absolute http(s) URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
		throw violation("account.server must be http(s)");
	// 凭证绝不允许藏在 URL 里（否则 UDS 字段就成了 Authorization 的旁路）。
	if (parsed.username.length > 0 || parsed.password.length > 0)
		throw violation("account.server must not embed credentials");
	const login = requireString(value.login, "account.login");
	// env 材料指纹（pi-onedev#173 轮 2 / P1-1）：只允许出现在 env 选择上，且必须是
	// `env_<sha256 前 32 hex>` 的形状——它是摘要，不是 token 旁路（token 仍不是 UDS 字段）。
	const envMaterial = value.envMaterial;
	if (envMaterial !== undefined) {
		if (kind !== "env")
			throw violation("account.envMaterial is only allowed with selection.kind=env");
		if (typeof envMaterial !== "string" || !/^env_[0-9a-f]{32}$/.test(envMaterial))
			throw violation("account.envMaterial must be env_<32 hex>");
	}
	if (!isRecord(value.credential)) throw violation("account.credential must be an object");
	assertKeys(value.credential, CREDENTIAL_KEYS, "account.credential");
	const credentialKind = value.credential.kind;
	if (credentialKind === "token") {
		if ("vaultKey" in value.credential)
			throw violation("account.credential token kind must not carry vaultKey");
		return {
			configPath,
			selection: { kind: kind as AccountDescriptor["selection"]["kind"], accountName },
			server,
			login,
			credential: { kind: "token" },
			...(envMaterial === undefined ? {} : { envMaterial }),
		};
	}
	if (credentialKind === "vaultKey") {
		const vaultKey = requireString(value.credential.vaultKey, "account.credential.vaultKey");
		return {
			configPath,
			selection: { kind: kind as AccountDescriptor["selection"]["kind"], accountName },
			server,
			login,
			credential: { kind: "vaultKey", vaultKey },
			...(envMaterial === undefined ? {} : { envMaterial }),
		};
	}
	throw violation("account.credential.kind must be token|vaultKey");
}

function validateStatusStream(value: unknown, binary: boolean): string[] {
	if (binary) throw violation("request must not set both binary and statusStream");
	if (!Array.isArray(value) || value.length === 0 || value.length > 64)
		throw violation("request.statusStream must be a non-empty array of status names");
	const stops: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || entry.length === 0 || entry.length > 64)
			throw violation("request.statusStream entries must be non-empty strings");
		stops.push(entry);
	}
	return stops;
}

function validateRequestSpec(payload: Json, limits: ProtocolLimits): RequestSpec {
	const method = payload.method;
	if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE")
		throw violation("request.method must be one of GET|POST|PUT|DELETE");
	const rawPath = requireString(payload.path, "request.path");
	// "任意完整 URL"是独立规则（不靠字符集兜底）；协议相对 URL 同属越权形态。
	if (rawPath.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath))
		throw violation("request.path must be a relative OneDev API path; URLs are refused");
	let safePath: string;
	try {
		safePath = assertSafeApiPath(rawPath);
	} catch {
		// 不回显原路径：它可能带着调用方硬塞的凭证片段。
		throw violation("request.path failed the shared path guard (unsafe characters or ..)");
	}
	const spec: RequestSpec = { method, path: safePath };
	const query = validateQuery(payload.query);
	if (query !== undefined) spec.query = query;
	if (payload.bodyBase64 !== undefined) {
		if (payload.body !== undefined)
			throw violation("request must not set both body and bodyBase64");
		spec.body = decodeBase64Binary(requireString(payload.bodyBase64, "request.bodyBase64"), limits);
	} else if (payload.body !== undefined) {
		spec.body = payload.body;
	}
	if (payload.contentType !== undefined)
		spec.contentType = requireString(payload.contentType, "request.contentType");
	if (payload.binary !== undefined) {
		if (typeof payload.binary !== "boolean") throw violation("request.binary must be boolean");
		spec.binary = payload.binary;
	}
	if (payload.statusStream !== undefined)
		spec.statusStream = validateStatusStream(payload.statusStream, spec.binary === true);
	return spec;
}

export function validateRequestFrame(
	raw: unknown,
	limits: ProtocolLimits = defaultLimits(),
	expectedMajor: number = PROTOCOL_MAJOR
): ValidatedCall {
	if (!isRecord(raw)) throw violation("frame must be a JSON object");
	const protocol = raw.protocol;
	if (
		!isRecord(protocol) ||
		typeof protocol.major !== "number" ||
		typeof protocol.minor !== "number"
	)
		throw violation("frame.protocol must be {major,minor}");
	if (protocol.major !== expectedMajor)
		throw protocolError(
			"DAEMON_INCOMPATIBLE",
			`protocol major mismatch: peer offered ${protocol.major}, this side speaks ${expectedMajor}; refusing to continue (no silent downgrade)`
		);
	const id = requireString(raw.id, "frame.id");
	if (typeof raw.op !== "string" || !OPS.includes(raw.op as Op)) throw violation("unknown op");
	const op = raw.op as Op;
	const payload = raw.payload === undefined ? {} : raw.payload;
	if (!isRecord(payload)) throw violation("frame.payload must be an object");
	assertKeys(payload, PAYLOAD_KEYS[op], `op ${op}`);
	switch (op) {
		case "hello":
			return {
				op: "hello",
				id,
				...(typeof payload.clientVersion === "string"
					? { clientVersion: payload.clientVersion }
					: {}),
			};
		case "cancel":
			return { op: "cancel", id, requestId: requireString(payload.requestId, "cancel.requestId") };
		case "runtime.status":
			return { op: "runtime.status", id };
		case "session.describe":
			return { op: "session.describe", id, account: validateAccount(payload.account) };
		case "me":
			return { op: "me", id, account: validateAccount(payload.account) };
		case "session.invalidate":
			return { op: "session.invalidate", id, account: validateAccount(payload.account) };
		case "request":
			return {
				op: "request",
				id,
				account: validateAccount(payload.account),
				spec: validateRequestSpec(payload, limits),
			};
		case "download": {
			const rawPath = requireString(payload.path, "download.path");
			let safePath: string;
			try {
				// 🔴 与客户端/Direct/业务层**同一份**白名单（runtime/download-path.ts）。
				safePath = parseDownloadPath(rawPath).path;
			} catch {
				// 不回显原路径：它可能带着调用方硬塞的凭证片段。
				throw violation(
					"download.path failed the shared download-path guard (unsafe characters, traversal, or a non-~downloads route)"
				);
			}
			return { op: "download", id, account: validateAccount(payload.account), path: safePath };
		}
	}
}

function validateWireError(value: unknown): StructuredError {
	if (!isRecord(value)) throw violation("response.error must be an object");
	// 🔴 与 errorFromWire 同一个归一入口（pi-onedev#172 轮 2 / P2-1）：非法/原型链病因码在
	// 入站就塌缩成 UNKNOWN，绝不让 "toString"/"constructor" 这类成员进入 OneDevError。
	const code = normalizeWireCode(value.code);
	const message = typeof value.message === "string" ? value.message : "daemon error";
	return {
		code,
		message,
		...(typeof value.status === "number" ? { status: value.status } : {}),
		...(typeof value.hint === "string" ? { hint: value.hint } : {}),
	};
}

export function validateResponseFrame(raw: unknown): ResponseFrame {
	if (!isRecord(raw)) throw violation("response must be a JSON object");
	if (raw.ok === true)
		return { ok: true, id: requireString(raw.id, "response.id"), result: raw.result };
	if (raw.ok !== false) throw violation("response.ok must be boolean");
	const error = validateWireError(raw.error);
	if (raw.fatal === true) return { ok: false, fatal: true, error };
	return { ok: false, id: requireString(raw.id, "response.id"), error };
}
