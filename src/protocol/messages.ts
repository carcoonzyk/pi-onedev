/**
 * UDS 协议线格式（pi-onedev#172）：请求/响应/握手 + 入站白名单校验。
 *
 * 请求帧：{ protocol:{major,minor}, id, op, payload }
 * 响应帧：{ id, ok:true, result } / { id, ok:false, error:{code,message,status?,hint?} }
 * fatal 帧：{ ok:false, fatal:true, error }——帧层已损坏、无法关联到 id 时的唯一出口。
 *
 * 🔴 入站校验是**白名单**：每个 op 只允许列出的 payload 字段，任何未知字段（例如
 * headers / authorization / url）一律 PROTOCOL_VIOLATION。凭证永远不是 UDS 字段。
 */
import type { HttpMethod, Query } from "../runtime/contract.js";
import type { StructuredError } from "./errors.js";

export type Op =
	| "hello"
	| "session.describe"
	| "me"
	| "request"
	| "download"
	| "cancel"
	| "session.invalidate"
	| "runtime.status";

export const OPS: readonly Op[] = [
	"hello",
	"session.describe",
	"me",
	"request",
	"download",
	"cancel",
	"session.invalidate",
	"runtime.status",
];

export interface ProtocolVersion {
	major: number;
	minor: number;
}

export type AccountSelectionKind = "explicit" | "env" | "default";

/** 账号选择上下文（显式 > 环境覆盖 > 默认账号；决议 #167）。 */
export interface AccountSelection {
	kind: AccountSelectionKind;
	accountName: string;
}

/** 凭证**来源**，不是凭证本身：token 永不进入 UDS 字段。 */
export interface AccountCredential {
	kind: "token" | "vaultKey";
	vaultKey?: string;
}

/** 每次 RPC 携带的无 token 规范化账号描述（daemon 据此派生会话键并重新校验配置）。 */
export interface AccountDescriptor {
	configPath: string;
	selection: AccountSelection;
	server: string;
	login: string;
	credential: AccountCredential;
	/**
	 * **env 账号的环境材料指纹**（pi-onedev#173 轮 2 / P1-1；决议 #167 §1）。
	 *
	 * env 账号的凭证不在配置里，而在**进程环境**里——daemon 用自己启动时的
	 * `PI_ONEDEV_TOKEN` 解析，就会静默把启动者的 token 交给后来任何一个 Pi 会话。
	 * 所以 env 会话必须自带一个**不可逆**的材料指纹（sha256(token|server|login)）：
	 * daemon 只在它与**自己** env 算出的值逐字相等时才继续，否则 DAEMON_ENV_MISMATCH。
	 *
	 * 它是单向摘要、不是 bearer 凭证，也不是 token 本身（token 仍然永不进入 UDS 字段）；
	 * 缺失同样被视为"无法证明同源" ⇒ fail-closed。仅 `selection.kind === "env"` 允许携带。
	 */
	envMaterial?: string;
}

/** 受约束的认证请求：只允许方法 + OneDev 相对 API 路径 + query + body。 */
export interface RequestSpec {
	method: HttpMethod;
	path: string;
	query?: Query;
	body?: unknown;
	/** 二进制请求体的显式 base64 字段（与 body 互斥）。 */
	bodyBase64?: string;
	contentType?: string;
	/** true = 期望二进制响应（build log 等）。 */
	binary?: boolean;
	/** 状态帧监视（pi-onedev#265）：只收集 status 帧、跳过日志正文，见终态即返回。 */
	statusStream?: string[];
}

/** 请求帧信封（唯一成形点在 uds/connection.ts 的 send）。 */
export interface RequestFrame {
	protocol: ProtocolVersion;
	id: string;
	op: Op;
	payload: Record<string, unknown>;
}

export interface HelloAck {
	protocolMajor: number;
	protocolMinor: number;
	instanceId: string;
	serverVersion: string;
}

export interface RequestResult {
	body?: unknown;
	/** 二进制响应的显式 base64 字段（解码上限由两侧共同执行）。 */
	binaryBase64?: string;
	contentType?: string;
	status?: number;
}

/** 非秘密会话描述（doctor / 诊断消费；不含凭证）。 */
export interface SessionDescription {
	sessionKey: string;
	account: AccountDescriptor;
	protocolMajor: number;
	protocolMinor: number;
	capabilities: string[];
}

/**
 * 附件**落盘下载**能力名（pi-onedev#192 的唯一声明点）。
 *
 * 客户端只按能力名判断 daemon 是否支持 `download` op：老 daemon 没有这个名字（也就会把
 * op 当 unknown op 拒掉），于是"该升级 daemon"这一条行动指引必须由客户端在**发帧前**给出。
 */
export const DOWNLOAD_CAPABILITY = "download.attachment";

/**
 * 状态帧流能力名（pi-onedev#265）：`request` 携带 `statusStream` 时由 daemon 增量读
 * 上游日志流的 status 帧并只回 `{status}`，日志正文不进入 UDS 帧（因此 >8MiB 也能 wait）。
 * 老 daemon 没有这个名字 ⇒ 客户端在发帧前点名 DAEMON_INCOMPATIBLE，而不是把它当成
 * 协议违规。
 */
export const STATUS_STREAM_CAPABILITY = "request.status-frames";

/**
 * 能力表（minor 兼容扩展的载体：客户端按能力名判断，不按版本号猜）。
 *
 * 住在 wire 类型旁边而不是 `uds/server.ts`：它是 `SessionDescription.capabilities` 的
 * **唯一生产者**，属于“线上宣告的形状”。（pi-onedev#172 轮 3 / W-2：抽出后 server.ts 回到 300 行健康基准内。）
 */
export const SERVER_CAPABILITIES: readonly string[] = [
	"cancel",
	"account.descriptor",
	"request.binary.base64",
	STATUS_STREAM_CAPABILITY,
	DOWNLOAD_CAPABILITY,
	"session.describe",
	"session.invalidate",
	"runtime.status",
];

/** 校验后的请求（按 op 收窄，server 侧据此分派；不做业务处理）。 */
export type ValidatedCall =
	| { op: "hello"; id: string; clientVersion?: string }
	| { op: "session.describe"; id: string; account: AccountDescriptor }
	| { op: "me"; id: string; account: AccountDescriptor }
	| { op: "request"; id: string; account: AccountDescriptor; spec: RequestSpec }
	| { op: "download"; id: string; account: AccountDescriptor; path: string }
	| { op: "cancel"; id: string; requestId: string }
	| { op: "session.invalidate"; id: string; account: AccountDescriptor }
	| { op: "runtime.status"; id: string };

export type ResponseFrame =
	| { ok: true; id: string; result: unknown }
	| { ok: false; id: string; error: StructuredError }
	| { ok: false; fatal: true; error: StructuredError };

/** 服务端自身事实（instanceId / 版本 / 连接与活动请求数）：runtime.status 的必填骨架。 */
export interface ServerFacts {
	instanceId: string;
	serverVersion: string;
	protocolMajor: number;
	protocolMinor: number;
	uptimeMs: number;
	connections: number;
	activeRequests: number;
}

/** runtime.status 结果：服务端事实 + handler 自有明细（daemon 决定，骨架不编造）。 */
export interface RuntimeStatus extends ServerFacts {
	detail?: Record<string, unknown>;
}
