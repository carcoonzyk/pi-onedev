/**
 * 会话注册表的**只读视图**（pi-onedev#173）。
 *
 * 独立成文件的两个理由：① store.ts 已到 300 行基准线（拆视图而不是删注释）；② 这些形状是
 * W6 doctor 的消费面，把它们与状态机放在同一文件会让"哪些是只读契约"看不出来。
 *
 * 🔴 全部字段**非秘密**：没有 token、没有 Authorization、没有 vaultKey 值、没有可逆指纹。
 * `sessionKey` / `scopeKey` 是 sha256 前 16/24 hex，只用于"这是哪一代"的比对。
 */
import type { QueueStats } from "../runtime/contract.js";
import type { PoolStats } from "../runtime/transport.js";

export interface SessionSnapshot {
	sessionKey: string;
	scopeKey: string;
	generation: number;
	configPath: string;
	server: string;
	login: string;
	credentialKind: "token" | "vaultKey";
	inFlight: number;
	retiredGenerations: number;
	/** 本作用域的代际回收失败次数（pi-onedev#174；自由文本诊断只走 daemon 日志，不上 wire）。 */
	closeFailures: number;
	me: { upstreamAttempts: number; upstreamOk: number; cacheHits: number };
	credentialResolutions: number;
	/** 本代有界队列的真实事实（pi-onedev#174；Direct 路径恒 0 且没有 pool）。 */
	queue: QueueStats;
	/** 本代 scoped 池的事实（建连/上游尝试/重试/背压拒绝）；Direct 路径缺席。 */
	pool?: PoolStats;
	lastAuth: { ok: boolean; at: number; code?: string } | null;
}

export interface InvalidateResult {
	invalidated: true;
	sessionKey: string;
	generation: number;
	retiredGenerations: number;
	inFlight: number;
}
