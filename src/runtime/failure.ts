/**
 * 结构化故障病因（pi-onedev#171；决议 #168「错误保留结构化 cause：code、phase、
 * 脱敏 message、attempts；最终仍符合现有错误信封」）。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（根因票 #162 的直接仪器）
 * ---------------------------------------------------------------------------
 * 「fetch failed」是一个**信息量为零**的报错：DNS 不解析、端口没监听、TLS 握手失败、
 * 请求超时、调用方取消——五种完全不同的行动路线，在 Node 的 fetch 里全部塌缩成同一个
 * `TypeError: fetch failed`，真正的原因藏在 `err.cause` 链里（undici 的 `ECONNREFUSED`
 * 常常再包一层 `AggregateError`）。没有这层分类，诊断只能靠猜。
 *
 * 本文件只做一件事：把 Node/undici 的错误对象链**解开并归一**成
 * `{ code, phase, message, attempts }`。message 由调用方传入的 `redact` 脱敏
 * （客户端传 `mask`），所以 token 不会出现在病因里。
 *
 * 阶段（phase）语义 —— 一次请求的生命周期：
 *   config      配置/构造（URL 非法 / 非 http(s)），零网络（生产者：client.ts 构造器）
 *   credential  凭证解析（pi-vault-rust），零网络
 *   connect     TCP/TLS 建连（DNS、拒绝、握手、建连超时）
 *   request     请求在途（连接被重置/中断、调用方取消）
 *   response    等响应头 / 收到非 2xx 状态
 *   body        读响应体（body idle 超时）
 *   decode      解析响应体（JSON 解码；本轮不产生，W2 结构化错误会用）
 */

/** 请求生命周期里的故障阶段。 */
export type FailurePhase =
	| "config"
	| "credential"
	| "connect"
	| "request"
	| "response"
	| "body"
	| "decode";

/** 病因码：每个码对应一条**不同的行动路线**，不是同一个"网络错误"的别名。 */
export type FailureCauseCode =
	| "CONFIG_INVALID"
	| "CREDENTIAL_MISSING"
	| "CREDENTIAL_LOCKED"
	| "CREDENTIAL_UNAVAILABLE"
	| "DNS_FAILURE"
	| "CONNECT_TIMEOUT"
	| "CONNECTION_REFUSED"
	| "CONNECTION_RESET"
	| "TLS_FAILURE"
	| "HEADERS_TIMEOUT"
	| "BODY_TIMEOUT"
	| "CANCELLED"
	| "HTTP_STATUS"
	// pi-onedev#172（W2）：UDS 传输层的四个新病因。既有成员语义与取值一个不动；
	// 追加而不是重命名，因为每一条都对应**不同的行动路线**：
	//   DAEMON_DISCONNECTED  daemon 连接断了（可重连；写请求绝不自动重放）
	//   DAEMON_INCOMPATIBLE  协议 major 不兼容（不许静默降级，需受控重载）
	//   PROTOCOL_VIOLATION   帧/白名单/限额被违反（调用方或 daemon 的协议 bug）
	//   RUNTIME_BUSY         运行时准入被拒（W4 的有界队列/连接池饱和）
	| "DAEMON_DISCONNECTED"
	| "DAEMON_INCOMPATIBLE"
	| "PROTOCOL_VIOLATION"
	| "RUNTIME_BUSY"
	// pi-onedev#173（W3）：运行时目录/socket/锁文件的权限、owner 或路径类型不合法。
	// 行动路线与其它码完全不同（改权限/换目录），且必须**零传输尝试**、绝不 unlink 别人。
	| "DAEMON_SOCKET_INSECURE"
	// pi-onedev#173 轮 2（P1-1）：env 账号的会话身份与 daemon 启动时的环境身份不一致。
	// 行动路线是"让 daemon 用同一 env 重启，或改用配置里的具名账号"——不是重试、不是降级。
	| "DAEMON_ENV_MISMATCH"
	| "UNKNOWN";

/**
 * 一条结构化病因。
 *
 * `attempts` 是**真的传输尝试次数**（本次实现无重试，恒为 1；W4 的幂等 GET 重试会把
 * 真实尝试数写进来）。凭证类故障没有任何传输尝试，记 0——不要把"没发出去的请求"算成一次。
 */
export interface FailureCause {
	code: FailureCauseCode;
	phase: FailurePhase;
	/** 已脱敏的诊断消息（不含 token；由调用方的 redact 保证）。 */
	message: string;
	attempts: number;
}

export interface ClassifyOptions {
	/** 真实传输尝试次数（默认 1 = 单次尝试，无重试）。 */
	attempts?: number;
	/** 脱敏函数（客户端传 `mask`）；缺省不脱敏，仅用于纯单测。 */
	redact?: (text: string) => string;
}

/** 病因链节点（`Error` / AggregateError 的子错误 / 任意带 code 的抛出品）。 */
interface ChainNode {
	name: string;
	message: string;
	code: string | undefined;
}

/** 判定顺序即优先级：越靠前越具体（timeout > 取消 > TLS > DNS > 拒绝 > 重置）。 */
const CODE_TABLE: ReadonlyArray<readonly [RegExp, FailureCauseCode, FailurePhase]> = [
	[/^UND_ERR_CONNECT_TIMEOUT$/, "CONNECT_TIMEOUT", "connect"],
	[/^(?:ABORT_ERR|UND_ERR_ABORTED)$/, "CANCELLED", "request"],
	[/^UND_ERR_HEADERS_TIMEOUT$/, "HEADERS_TIMEOUT", "response"],
	[/^UND_ERR_BODY_TIMEOUT$/, "BODY_TIMEOUT", "body"],
	[/^(?:CERT_[A-Z0-9_]+|ERR_TLS_[A-Z0-9_]+|ERR_SSL_[A-Z0-9_]+)$/, "TLS_FAILURE", "connect"],
	[/^(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|EAI_NODATA)$/, "DNS_FAILURE", "connect"],
	[/^ECONNREFUSED$/, "CONNECTION_REFUSED", "connect"],
	[/^(?:ECONNRESET|EPIPE|ECONNABORTED)$/, "CONNECTION_RESET", "request"],
];

/** 链深度上限：防环形 `cause`（`err.cause = err`）把诊断变成死循环。 */
const MAX_CHAIN_DEPTH = 8;

/** 节点总数上限：防**超宽** AggregateError（几万个子错误）把分类变成一次全量拷贝。 */
const MAX_CHAIN_NODES = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * 把一个错误对象写成链节点，并（深度有界地）展开它的 `AggregateError.errors`。
 *
 * 🔴 为什么 `errors` 也必须带 `depth`/`seen`（pi-onedev#171 轮 2 / P2-2）：
 * `cause` 链有界而 `errors` 无界是个**假守卫**——`err.errors = [err]`（或两个对象
 * 互引 `a.errors=[b]`、`b.cause=a`）会绕过 cause 链的深度上限，直接
 * `RangeError: Maximum call stack size exceeded`。诊断代码在调用方**正在处理故障**时
 * 再抛一个栈溢出，等于把故障叠加成不可诊断的形态。
 */
function pushNode(out: ChainNode[], value: unknown, depth: number, seen: Set<unknown>): void {
	if (out.length >= MAX_CHAIN_NODES) return;
	if (depth > MAX_CHAIN_DEPTH) return;
	if (!isRecord(value)) return;
	// 环形 errors / cause↔errors 互引：同一个对象只展开一次，否则递归永不收敛。
	if (seen.has(value)) return;
	seen.add(value);
	const name = typeof value.name === "string" ? value.name : "";
	const message = typeof value.message === "string" ? value.message : "";
	const code = typeof value.code === "string" ? value.code : undefined;
	if (name.length > 0 || message.length > 0 || code !== undefined) {
		out.push({ name, message, code });
	}
	// AggregateError（undici 在多地址建连失败时会聚合）：子错误逐条展开。
	const errors = value.errors;
	if (Array.isArray(errors)) for (const inner of errors) pushNode(out, inner, depth + 1, seen);
}

/**
 * 解开 `err.cause` 链（含 `AggregateError.errors`）。深度与节点数有界，防环形 cause。
 */
function flatten(err: unknown): ChainNode[] {
	const out: ChainNode[] = [];
	const seen = new Set<unknown>();
	let cur: unknown = err;
	for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
		if (cur === undefined || cur === null || seen.has(cur)) break;
		pushNode(out, cur, depth, seen);
		cur = isRecord(cur) ? cur.cause : undefined;
	}
	return out;
}

/** 最先命中表的病因（顺序即优先级）；无命中 ⇒ undefined。 */
function matchTable(nodes: ChainNode[]): readonly [FailureCauseCode, FailurePhase] | undefined {
	for (const [re, code, phase] of CODE_TABLE) {
		if (nodes.some((node) => node.code !== undefined && re.test(node.code))) return [code, phase];
	}
	// 取消：fetch 被 AbortSignal 打断时 Node 抛 `AbortError`（无 code 字段）。
	if (nodes.some((node) => node.name === "AbortError" || node.name === "TimeoutError"))
		return ["CANCELLED", "request"];
	return undefined;
}

function redact(text: string, opts: ClassifyOptions): string {
	const fn = opts.redact;
	return fn ? fn(text) : text;
}

/**
 * 分类一次传输失败（建连/在途/读体）。
 *
 * 🔴 负控契约：**裸 `new TypeError("fetch failed")`（cause 链完全为空）也必须给出
 * `phase:"connect"` + `code:"UNKNOWN"`**——"不知道具体原因"不等于"没有病因"，
 * 否则 W6 doctor 会把未知故障重新塌缩成一句 fetch failed。
 */
export function classifyTransportCause(err: unknown, opts: ClassifyOptions = {}): FailureCause {
	const nodes = flatten(err);
	const matched = matchTable(nodes);
	const code: FailureCauseCode = matched ? matched[0] : "UNKNOWN";
	const phase: FailurePhase = matched ? matched[1] : "connect";
	// 最深（最具体）的非空消息：`fetch failed` 是外壳，真正的病因在内层。
	const specific = [...nodes].reverse().find((node) => node.message.length > 0);
	const message = specific?.message ?? "fetch failed";
	return { code, phase, message: redact(message, opts), attempts: opts.attempts ?? 1 };
}

/** HTTP 非 2xx：有响应 ⇒ phase 恒为 response（不是网络故障，别混）。 */
export function httpStatusCause(
	status: number,
	message: string,
	opts: ClassifyOptions = {}
): FailureCause {
	return {
		code: "HTTP_STATUS",
		phase: "response",
		message: redact(`HTTP ${status}: ${message}`, opts),
		attempts: opts.attempts ?? 1,
	};
}

/**
 * 配置/构造阶段失败（URL 非法 / 非 http(s)）。
 *
 * 零网络 ⇒ `attempts: 0`。唯一生产者是 `DirectOneDevClient` 的构造器——
 * 本仓不在别处校验 server（config.ts 只校验"非空字符串"），所以这条病因就是
 * 「用户把 server 写坏了」在诊断面上的唯一入口。
 */
export function configInvalidCause(message: string): FailureCause {
	return { code: "CONFIG_INVALID", phase: "config", message, attempts: 0 };
}

/**
 * 运行时目录 / socket / 锁文件的本地安全前置失败（pi-onedev#173；决议 #166 §2）。
 *
 * 零网络、零传输尝试 ⇒ `attempts: 0`；phase 归 "config"（行动都是"修本地环境/权限"，
 * 不是"重试网络"）。生产者只有 daemon/paths.ts、daemon/socket-file.ts、daemon/lock.ts：
 * EACCES、symlink、路径类型异常、owner 不是自己，全部走这一个病因。
 */
export function socketInsecureCause(message: string): FailureCause {
	return { code: "DAEMON_SOCKET_INSECURE", phase: "config", message, attempts: 0 };
}

/**
 * env 账号无法证明与 daemon 同源（pi-onedev#173 轮 2 / P1-1；决议 #167 §1）。
 *
 * 🔴 为什么必须生成**独立病因码**而不是复用 HTTP_STATUS/401：这里的请求**一次都没发出去**
 * （attempts 0、零上游），行动是"换掉 daemon 或用具名账号"，与"密钥被服务端拒绝"完全不同。
 * 归到 401 会让 doctor 指引用户去刷新一个根本没被拒绝的 token。
 */
export function daemonEnvMismatchCause(message: string): FailureCause {
	return { code: "DAEMON_ENV_MISMATCH", phase: "config", message, attempts: 0 };
}

/**
 * 凭证解析失败（pi-vault-rust 边界）。没有任何传输尝试 ⇒ `attempts: 0`，
 * phase 恒为 credential。三种码对应三条行动路线：补 token、解锁 vault、查 vaultKey。
 */
export function credentialCause(
	code: "CREDENTIAL_MISSING" | "CREDENTIAL_LOCKED" | "CREDENTIAL_UNAVAILABLE",
	message: string
): FailureCause {
	return { code, phase: "credential", message, attempts: 0 };
}
