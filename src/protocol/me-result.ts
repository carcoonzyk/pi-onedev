/**
 * `me` 的结果信封（pi-onedev#173）：身份 + **本次调用**的记账事实（成功与失败**都**带账）。
 *
 * 为什么需要它（#173 验收项，W2 移交）：身份缓存的 owner 是 daemon（决议 #167），所以
 * "是否命中缓存 / 有没有真的打上游"只有 daemon 知道。UDS 客户端若只把 User 透传，Pi 进程里的
 * `metricsSnapshot().me` 永远是 0/0/0 —— doctor 在 UDS 路径上读不到身份请求的真实次数，
 * 而这正是根因票 #162 要的仪器。于是 daemon 在结果里附上三本账的**增量**，客户端原样入账，
 * Direct 与 UDS 的口径因此逐字段一致。
 *
 * 失败路径（轮 3 / P2-1）：daemon 里"这次 me 打了几次上游、成了几次"只有 daemon 知道，
 * 而 `throw` 会把事实一起丢掉 ⇒ 客户端账恒 0 而 daemon 账 1（或 401 刷新后的 2），与 Direct
 * 的口径（失败也记一次 attempt）分家。所以失败也返回信封：`me` 是事实、`error` 是那次失败的
 * 结构化错误（四键，与 wire 错误帧同形），由客户端**先入账再重建错误抛出**——调用方看到的仍然
 * 是一次 throw，不是"返回了错误对象"。
 *
 * 兼容：不带信封的 `User`（W2 的测试替身 handler）仍被接受——信封是**可选**扩展。
 */
import type { StructuredError } from "./errors.js";

export interface MeCallFacts {
	/** 本次调用是否命中 daemon 侧缓存（命中 ⇒ 零上游请求）。 */
	cached: boolean;
	/** 本次调用触发了几次上游身份请求**尝试**（0 或 1）。 */
	attempts: number;
	/** 其中成功几次（0 或 1）。 */
	ok: number;
	/** 本次调用命中的缓存次数（0 或 1）。 */
	cacheHits: number;
}

export interface MeEnvelope {
	/** 成功时是被查到的 User；失败时是 null（错误在 `error`）。 */
	user: unknown;
	me: MeCallFacts;
	/** 本次 RPC 的失败（结构化四键，已由 daemon 脱敏）。成功时缺省。 */
	error?: StructuredError;
}

export function meEnvelope(user: unknown, me: MeCallFacts): MeEnvelope {
	return { user, me };
}

/** 失败信封：**账必须跟着错误一起回去**（否则客户端无法与 daemon 同口径）。 */
export function meFailureEnvelope(me: MeCallFacts, error: StructuredError): MeEnvelope {
	return { user: null, me, error };
}

/** 结构收窄（不是类型断言）：三个计数必须是数字，否则视为"没有信封"。 */
export function readMeEnvelope(value: unknown): MeEnvelope | null {
	if (typeof value !== "object" || value === null) return null;
	const rec = value as Record<string, unknown>;
	if (typeof rec.me !== "object" || rec.me === null) return null;
	const facts = rec.me as Record<string, unknown>;
	if (typeof facts.cached !== "boolean") return null;
	if (typeof facts.attempts !== "number" || typeof facts.ok !== "number") return null;
	if (typeof facts.cacheHits !== "number") return null;
	const me: MeCallFacts = {
		cached: facts.cached,
		attempts: facts.attempts,
		ok: facts.ok,
		cacheHits: facts.cacheHits,
	};
	if ("error" in rec) return { user: rec.user ?? null, me, error: readStructuredError(rec.error) };
	if (!("user" in rec)) return null;
	return { user: rec.user, me };
}

/**
 * `error` 字段的结构收窄。
 *
 * 收不窄时**不能**当作"没有信封"（那会让客户端把错误对象当成 User 返回——静默错值）。
 * 这里退化成一条明确的 PROTOCOL_VIOLATION：daemon 回了个坏信封，客户端要响亮。
 */
function readStructuredError(value: unknown): StructuredError {
	if (typeof value === "object" && value !== null) {
		const rec = value as Record<string, unknown>;
		if (typeof rec.code === "string" && typeof rec.message === "string") {
			return {
				code: rec.code as StructuredError["code"],
				message: rec.message,
				...(typeof rec.status === "number" ? { status: rec.status } : {}),
				...(typeof rec.hint === "string" ? { hint: rec.hint } : {}),
			};
		}
	}
	return { code: "PROTOCOL_VIOLATION", message: "daemon returned a malformed me error envelope" };
}
