/**
 * 第 6 层：上游只读 me（pi-onedev#176）。
 *
 * 这是**唯一**会打上游的一项，也是总分三态里 UNHEALTHY 的锚点：默认账号能否完成基本认证
 * 读取（决议 #170 §3）。所有失败都带结构化病因（code/phase/attempts），不塌缩成
 * "fetch failed"；doctor 自己另有一次有界超时（超时标明"doctor 超时"，不与上游超时混谈）。
 */
import type { RawItem } from "../types.js";

export interface UpstreamFacts {
	/** 是否真的发起了 me 调用（配置/daemon 前置失败时为 false）。 */
	attempted: boolean;
	latencyMs: number | null;
	timeoutMs: number;
	doctorTimedOut: boolean;
	error: {
		code?: string;
		phase?: string;
		attempts?: number;
		status?: number;
		message: string;
	} | null;
	identity: { id?: number | string; name?: string } | null;
}

function hintFor(error: UpstreamFacts["error"]): string {
	switch (error?.code) {
		case "RUNTIME_BUSY":
			return "daemon 有界队列/等待预算拒绝（RUNTIME_BUSY）：等背压过去再复检；doctor 不调池参数";
		case "HTTP_STATUS":
			return error.status === 401
				? "凭证被上游拒绝（401）：换 token/vaultKey（已按会话单刷一次仍失败）"
				: "上游返回非 2xx：看 server 与账号权限";
		case "HEADERS_TIMEOUT":
		case "CONNECT_TIMEOUT":
		case "DNS_FAILURE":
		case "CONNECTION_REFUSED":
		case "CONNECTION_RESET":
		case "TLS_FAILURE":
			return "传输层失败：查网络/DNS/代理（daemon 侧 pool 保留代理环境语义）";
		case "DAEMON_DISCONNECTED":
			return "daemon 断连：重试一次；写请求不会被自动重放";
		case "CREDENTIAL_LOCKED":
		case "CREDENTIAL_MISSING":
		case "CREDENTIAL_UNAVAILABLE":
			return "凭证病因：见 [账号凭证] 段";
		default:
			return "看 code/phase：credential/config 段属本地，connect/response 段属网络或上游";
	}
}

export function upstreamItems(facts: UpstreamFacts): RawItem[] {
	if (!facts.attempted) {
		return [
			{
				id: "upstream.me",
				status: "NOT_RUN",
				detail: "未发起上游 me（前置层失败：配置或 daemon 不可用）",
				hint: "先修 [配置]/[UDS 与 daemon]；doctor 不会跳过基本认证读取就宣布健康",
			},
		];
	}
	const latency = facts.latencyMs === null ? "延迟=未知" : `延迟=${facts.latencyMs.toFixed(0)}ms`;
	if (facts.error === null) {
		const who =
			facts.identity === null
				? ""
				: ` · 身份=${facts.identity.name ?? "<未命名>"}${facts.identity.id === undefined ? "" : `(#${String(facts.identity.id)})`}`;
		return [
			{
				id: "upstream.me",
				status: "PASS",
				detail: `HTTP 200 · GET /users/me · ${latency}${who}`,
				hint: "",
			},
		];
	}
	const error = facts.error;
	const parts = [
		"GET /users/me 失败",
		`code=${error.code ?? "?"}`,
		`phase=${error.phase ?? "?"}`,
		`attempts=${String(error.attempts ?? 0)}`,
		error.status === undefined ? "" : `HTTP ${String(error.status)}`,
		facts.doctorTimedOut ? `doctor 超时（>${String(facts.timeoutMs)}ms）` : latency,
	].filter((part) => part !== "");
	return [
		{
			id: "upstream.me",
			status: "FAIL",
			detail: `${parts.join(" · ")} · ${error.message}`,
			hint: hintFor(error),
		},
	];
}
