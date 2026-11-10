/**
 * `runtime.status` 的 detail → doctor 视图（pi-onedev#176）。
 *
 * 边界：wire 上的 detail 是 `Record<string, unknown>`（daemon 决定形状），doctor **必须**
 * 防御性收窄，且**fail-closed**：形状不认识时返回 null 让上层说"未观测"，绝不把缺失字段
 * 当成 0 或 false（那会把"没测到"写成"测到健康"）。
 *
 * 单条会话形状不合法 ⇒ 整体 null：静默跳过坏会话会让 doctor 少报一代账号却仍然 HEALTHY。
 */
import type { QueueStats } from "../runtime/contract.js";
import type { PoolStats } from "../runtime/transport.js";

export interface SessionView {
	sessionKey: string;
	generation: number;
	configPath: string;
	server: string;
	login: string;
	credentialKind: "token" | "vaultKey";
	inFlight: number;
	retiredGenerations: number;
	closeFailures: number;
	me: { upstreamAttempts: number; upstreamOk: number; cacheHits: number };
	credentialResolutions: number;
	queue: QueueStats;
	pool: PoolStats | null;
	/** me 身份缓存的写入时刻（null = 本代还没有缓存）。 */
	meCachedAt: number | null;
	lastAuth: { ok: boolean; at: number; code?: string; phase?: string; attempts?: number } | null;
}

export interface LeaseView {
	connections: number;
	activeRequests: number;
	idleSince: number | null;
	idleMs: number;
	lastWorkAt: number;
}

export interface StatusView {
	sessions: SessionView[];
	/** daemon 侧的连接/活动请求（ServerFacts 之外的运行时明细）。 */
	connections: number | null;
	activeRequests: number | null;
	lease: LeaseView | null;
	/** 本次启动是否替换过陈旧 socket（daemon 自己的事实，doctor 只读）。 */
	replacedStaleSocket: boolean | null;
	stateWrites: number | null;
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function intOr(value: unknown, fallback: number): number {
	const n = num(value);
	return n === null ? fallback : Math.trunc(n);
}

function poolOf(value: unknown): PoolStats | null {
	const rec = record(value);
	if (rec === null) return null;
	const keys = [
		"activeRequests",
		"waiting",
		"maxWaiting",
		"waitMsTotal",
		"upstreamRequests",
		"retries",
		"busyRejections",
		"connects",
	] as const;
	for (const key of keys) if (num(rec[key]) === null) return null;
	if (typeof rec.closed !== "boolean") return null;
	return {
		activeRequests: intOr(rec.activeRequests, 0),
		waiting: intOr(rec.waiting, 0),
		maxWaiting: intOr(rec.maxWaiting, 0),
		waitMsTotal: intOr(rec.waitMsTotal, 0),
		upstreamRequests: intOr(rec.upstreamRequests, 0),
		retries: intOr(rec.retries, 0),
		busyRejections: intOr(rec.busyRejections, 0),
		connects: intOr(rec.connects, 0),
		closed: rec.closed,
	};
}

function lastAuthOf(value: unknown): SessionView["lastAuth"] {
	if (value === null || value === undefined) return null;
	const rec = record(value);
	if (rec === null) return null;
	const at = num(rec.at);
	if (typeof rec.ok !== "boolean" || at === null) return null;
	const code = str(rec.code);
	const phase = str(rec.phase);
	const attempts = num(rec.attempts);
	return {
		ok: rec.ok,
		at,
		...(code === null ? {} : { code }),
		...(phase === null ? {} : { phase }),
		...(attempts === null ? {} : { attempts: Math.trunc(attempts) }),
	};
}

function sessionOf(value: unknown): SessionView | null {
	const rec = record(value);
	if (rec === null) return null;
	const me = record(rec.me);
	const queue = record(rec.queue);
	const sessionKey = str(rec.sessionKey);
	const generation = num(rec.generation);
	const credentialKind = rec.credentialKind;
	if (me === null || queue === null || sessionKey === null || generation === null) return null;
	if (credentialKind !== "token" && credentialKind !== "vaultKey") return null;
	for (const key of ["upstreamAttempts", "upstreamOk", "cacheHits"] as const)
		if (num(me[key]) === null) return null;
	for (const key of ["waiting", "maxWaiting", "waitMsTotal"] as const)
		if (num(queue[key]) === null) return null;
	const meCachedAt =
		rec.meCachedAt === null || rec.meCachedAt === undefined ? null : num(rec.meCachedAt);
	if (rec.meCachedAt !== null && rec.meCachedAt !== undefined && meCachedAt === null) return null;
	return {
		sessionKey,
		generation: Math.trunc(generation),
		configPath: str(rec.configPath) ?? "",
		server: str(rec.server) ?? "",
		login: str(rec.login) ?? "",
		credentialKind,
		inFlight: intOr(rec.inFlight, 0),
		retiredGenerations: intOr(rec.retiredGenerations, 0),
		closeFailures: intOr(rec.closeFailures, 0),
		me: {
			upstreamAttempts: intOr(me.upstreamAttempts, 0),
			upstreamOk: intOr(me.upstreamOk, 0),
			cacheHits: intOr(me.cacheHits, 0),
		},
		credentialResolutions: intOr(rec.credentialResolutions, 0),
		queue: {
			waiting: intOr(queue.waiting, 0),
			maxWaiting: intOr(queue.maxWaiting, 0),
			waitMsTotal: intOr(queue.waitMsTotal, 0),
		},
		pool: poolOf(rec.pool),
		meCachedAt,
		lastAuth: lastAuthOf(rec.lastAuth),
	};
}

function leaseOf(value: unknown): LeaseView | null {
	const rec = record(value);
	if (rec === null) return null;
	const idleMs = num(rec.idleMs);
	if (idleMs === null) return null;
	const idleSince = rec.idleSince === null ? null : num(rec.idleSince);
	if (rec.idleSince !== null && idleSince === null) return null;
	return {
		connections: intOr(rec.connections, 0),
		activeRequests: intOr(rec.activeRequests, 0),
		idleSince,
		idleMs,
		lastWorkAt: intOr(rec.lastWorkAt, 0),
	};
}

/** detail → 视图；任何形状不合法的必需字段 ⇒ null（fail-closed）。 */
export function parseStatusView(detail: unknown): StatusView | null {
	const rec = record(detail);
	if (rec === null) return null;
	const sessionsRaw = rec.sessions;
	if (!Array.isArray(sessionsRaw)) return null;
	const sessions: SessionView[] = [];
	for (const entry of sessionsRaw) {
		const parsed = sessionOf(entry);
		if (parsed === null) return null;
		sessions.push(parsed);
	}
	const runtime = record(rec.runtime);
	const extra = runtime === null ? null : record(runtime.extra);
	return {
		sessions,
		connections: runtime === null ? null : num(runtime.connections),
		activeRequests: runtime === null ? null : num(runtime.activeRequests),
		lease: extra === null ? null : leaseOf(extra.lease),
		replacedStaleSocket:
			extra !== null && typeof extra.replacedStaleSocket === "boolean"
				? extra.replacedStaleSocket
				: null,
		stateWrites: extra === null ? null : num(extra.stateWrites),
	};
}
