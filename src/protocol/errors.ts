/**
 * 协议结构化错误（pi-onedev#172）。
 *
 * wire 形状固定四键：{code, message, status?, hint?}。code 取 FailureCauseCode（病因码），
 * 与工具层错误信封的 ErrorCode 是**两套面**：信封给调用方分支，病因给 doctor/诊断。
 * 本模块只做三件纯函数事：造 OneDevError、OneDevError -> wire body（含脱敏）、
 * wire body -> OneDevError。
 *
 * 🔴 病因码 → 阶段（phase）的映射只在这里定义：每加一个码必须显式说明它属于生命周期
 * 的哪一段，否则 doctor 又会把不同行动路线塌缩成同一个数字。
 */
import type { ErrorCode } from "../runtime/contract.js";
import { errorCodeFromStatus } from "../runtime/error-code.js";
import { OneDevError } from "../runtime/error.js";
import type { FailureCause, FailureCauseCode, FailurePhase } from "../runtime/failure.js";

/** wire 上的结构化错误（四键上限，不多不少）。 */
export interface StructuredError {
	code: FailureCauseCode;
	message: string;
	status?: number;
	hint?: string;
}

/**
 * 病因码 → 生命周期阶段。
 *  - DAEMON_DISCONNECTED：连接 daemon 失败/断开（connect）
 *  - DAEMON_INCOMPATIBLE：握手阶段就拒绝（config，**一次请求都没发**）
 *  - PROTOCOL_VIOLATION：帧/白名单/限额（decode）
 *  - RUNTIME_BUSY：准入被拒（request，请求没有到达上游）
 */
const PHASE_OF: Record<FailureCauseCode, FailurePhase> = {
	CONFIG_INVALID: "config",
	CREDENTIAL_MISSING: "credential",
	CREDENTIAL_LOCKED: "credential",
	CREDENTIAL_UNAVAILABLE: "credential",
	DNS_FAILURE: "connect",
	CONNECT_TIMEOUT: "connect",
	CONNECTION_REFUSED: "connect",
	CONNECTION_RESET: "request",
	TLS_FAILURE: "connect",
	HEADERS_TIMEOUT: "response",
	BODY_TIMEOUT: "body",
	CANCELLED: "request",
	HTTP_STATUS: "response",
	DAEMON_DISCONNECTED: "connect",
	DAEMON_INCOMPATIBLE: "config",
	PROTOCOL_VIOLATION: "decode",
	RUNTIME_BUSY: "request",
	// 本地安全前置（权限/owner/路径类型）：行动是"修本地环境"，不是"重试网络"。
	DAEMON_SOCKET_INSECURE: "config",
	// env 会话与 daemon 启动环境不同源：请求根本没发出去（零上游），行动是换 daemon / 换账号。
	DAEMON_ENV_MISMATCH: "config",
	UNKNOWN: "connect",
};

/** 取消语义的固定文案：**取消不证明写操作未执行**（决议 #168）。 */
const CANCELLED_MESSAGE =
	"request cancelled; the daemon may already have executed the write — cancellation does not prove it was not executed";

/** 没有任何传输尝试的病因（请求根本没发出去）。 */
const ZERO_ATTEMPT: ReadonlySet<FailureCauseCode> = new Set<FailureCauseCode>([
	"CONFIG_INVALID",
	"CREDENTIAL_MISSING",
	"CREDENTIAL_LOCKED",
	"CREDENTIAL_UNAVAILABLE",
	"DAEMON_INCOMPATIBLE",
	"DAEMON_ENV_MISMATCH",
	// pi-onedev#174：准入被拒（队列满 / 等待预算超时）时请求**一次都没发出去**。
	// 把它算成 1 次尝试会让 doctor 把「本地背压」误读成「上游打了一次」——
	// 所以 RUNTIME_BUSY 的 attempts 恒 0，与 CONFIG_INVALID 同档。
	"RUNTIME_BUSY",
]);

/**
 * 病因码 → 工具层信封 ErrorCode（两套面，别混：信封是给调用方分支的稳定面）。
 *
 * 🔴 pi-onedev#181：`CANCELLED` **映射为自身**。旧实现让它回落到 `UNKNOWN`，于是
 * "用户按了 Esc" 与 "真的未知错误" 在信封唯一可分支的字段上不可区分（决议 #168 §2
 * 的原文验收项）。信封形状不变，只是这个场景的 code 从 UNKNOWN 变 CANCELLED。
 */
function envelopeCode(code: FailureCauseCode, status: number | undefined): ErrorCode {
	// 取消优先：取消不证明写操作未执行，不能被一个恰好带 4xx 的状态改读成别的事实。
	if (code === "CANCELLED") return "CANCELLED";
	// 🔴 状态 → code 只有**一份**判据（`runtime/error-code.ts`）。这里曾经自带一套
	// （422/406 → VALIDATION、403 → UPSTREAM），与工具层的 `errorCodeFromStatus` 给出两个
	// 答案：同一个 403，直连是 AUTH、经 daemon 是 UPSTREAM。两套答案被"重建点丢 code"
	// 长期掩盖，pi-onedev#181 让 code 跟着重建点走之后立刻在 `#65` 爆红。
	if (status !== undefined) return errorCodeFromStatus(status);
	// 无 HTTP 状态 ⇒ 失败在传输/运行时链路上（断连、超时、DNS、背压…）：语义是"上游不可用"，
	// 不是"未知"。具体病因仍由 `cause.code` 区分（决议 #170 §1）。
	return "UPSTREAM";
}

export interface ProtocolErrorOptions {
	status?: number;
	hint?: string;
	/** 真实传输尝试次数（省略 = 1；握手前拒绝的病因恒 0）。 */
	attempts?: number;
}

/** 造一个带结构化病因的 OneDevError（wire / 客户端 / 服务端共用同一个构造点）。 */
export function protocolError(
	code: FailureCauseCode,
	message: string,
	options: ProtocolErrorOptions = {}
): OneDevError {
	const attempts = options.attempts ?? (ZERO_ATTEMPT.has(code) ? 0 : 1);
	const cause: FailureCause = { code, phase: PHASE_OF[code] ?? "connect", message, attempts };
	return new OneDevError(message, options.status, false, {
		code: envelopeCode(code, options.status),
		...(options.hint === undefined ? {} : { hint: options.hint }),
		cause,
	});
}

export function cancelledError(message: string = CANCELLED_MESSAGE): OneDevError {
	return protocolError("CANCELLED", message);
}

export function disconnectedError(detail?: string): OneDevError {
	return protocolError(
		"DAEMON_DISCONNECTED",
		detail === undefined
			? "onedev daemon connection closed"
			: `onedev daemon connection closed: ${detail}`,
		{ hint: "daemon 可能已重启；写请求不会被自动重放，请显式重试" }
	);
}

/** OneDevError -> wire body。message/hint 一律过 redact（daemon 必须注入真实 mask）。 */
export function serializeError(err: unknown, redact: (text: string) => string): StructuredError {
	if (err instanceof OneDevError) {
		const code: FailureCauseCode =
			err.cause?.code ?? (err.status === undefined ? "UNKNOWN" : "HTTP_STATUS");
		return {
			code,
			message: redact(err.message),
			...(err.status === undefined ? {} : { status: err.status }),
			...(err.hint === undefined ? {} : { hint: redact(err.hint) }),
		};
	}
	const message =
		err instanceof Error ? err.message : typeof err === "string" ? err : "daemon handler failed";
	return { code: "UNKNOWN", message: redact(message) };
}

/** wire body -> OneDevError（未知病因码塌缩为 UNKNOWN，不因对端版本差异崩掉客户端）。 */
/**
 * wire 上的病因码归一：只认 `PHASE_OF` 的**自有**键。
 *
 * 🔴 必须是 `Object.hasOwn` 而不是 `code in PHASE_OF`（pi-onedev#172 轮 2 / P2-1）：
 * `in` 会沿原型链命中 `Object.prototype` 的成员，于是 `errorFromWire({code:"toString"})`
 * 造出 `cause.code === "toString"`（非 `FailureCauseCode` 成员）、`cause.phase` 是一个
 * **函数**（`Object.prototype.toString`）。W6 doctor 按 phase 分支会静默落空——"未知病因
 * 码塌缩为 UNKNOWN"这条契约被原型链逃逸掉了。
 *
 * 这是**唯一**的归一入口：`errorFromWire` 与入站 `validateWireError` 都调它，不写第二份判据。
 */
export function normalizeWireCode(code: unknown): FailureCauseCode {
	if (typeof code !== "string") return "UNKNOWN";
	return Object.hasOwn(PHASE_OF, code) ? (code as FailureCauseCode) : "UNKNOWN";
}

export function errorFromWire(body: StructuredError): OneDevError {
	const code: FailureCauseCode = normalizeWireCode(body.code);
	// 🔴 不写死 attempts：零尝试病因（CONFIG_INVALID / CREDENTIAL_* / DAEMON_INCOMPATIBLE）在
	// `protocolError` 里由 ZERO_ATTEMPT 判据给出 0。写死 1 会让"vault locked 一次网络都没发"
	// 在客户端侧被记成"尝试过一次"——那正是 doctor 要区分的两件事（pi-onedev#173）。
	return protocolError(code, typeof body.message === "string" ? body.message : "daemon error", {
		...(body.status === undefined ? {} : { status: body.status }),
		...(body.hint === undefined ? {} : { hint: body.hint }),
	});
}
