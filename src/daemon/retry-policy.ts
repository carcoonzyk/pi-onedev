/**
 * 重试策略（pi-onedev#174；决议 #168 §4「仅幂等 GET 自动重试，最多两次额外尝试，
 * 有界指数退避+抖动；429 尊重有上限 Retry-After，503/504 可重试」）。
 *
 * 全部是**纯函数**：判定与延迟计算可以逐条用正负样本表钉住，不必靠端到端撞运气。
 * 判定分两处（各自一条判据，不合并）：
 *   - `isRetryableStatus`：**已收到响应**但状态可重试（429/503/504）；
 *   - `isRetryableFailure`：**没收到响应**（建连/超时/重置）且不是取消。
 * 写请求连这两处都不会进：调用方（daemon/pool.ts）在进入循环前就按方法把额度设成 0。
 */
export interface RetryPolicy {
	/** 额外尝试次数上限（默认 2 ⇒ 总共 3 次）。 */
	maxRetries: number;
	/** 指数退避基数（毫秒）。 */
	baseMs: number;
	/** 单次退避的硬上限（毫秒）。 */
	maxDelayMs: number;
	/** 429 的 Retry-After 上限（毫秒）：服务端说 120 秒也不许把队列压 120 秒。 */
	afterCapMs: number;
}

/** 可重试状态：503/504（暂时不可用/网关超时）与 429（限流）。其余 4xx/5xx 一律不重试。 */
const RETRYABLE_STATUS = new Set<number>([429, 503, 504]);

export function isRetryableStatus(status: number): boolean {
	return RETRYABLE_STATUS.has(status);
}

/** 传输失败是否可重试：取消与「响应已开始」不在其列（后者根本不会走到这里）。 */
export function isRetryableFailure(err: unknown): boolean {
	if (err instanceof Error && err.name === "AbortError") return false;
	const code = (err as { code?: unknown }).code;
	if (code === "UND_ERR_ABORTED" || code === "ABORT_ERR") return false;
	// 已开始读响应体后出错：请求可能已执行，GET 也无从保证幂等语义之外的重放安全。
	if (code === "UND_ERR_RES_CONTENT_LENGTH_MISMATCH") return false;
	return true;
}

/** `Retry-After` → 毫秒（`delta-seconds` 或 HTTP-date）；无法解析 ⇒ undefined。 */
function parseRetryAfterMs(
	header: string | null | undefined,
	now: number = Date.now()
): number | undefined {
	if (header === null || header === undefined) return undefined;
	const text = header.trim();
	if (text.length === 0) return undefined;
	if (/^\d+$/.test(text)) return Number(text) * 1000;
	const at = Date.parse(text);
	if (Number.isNaN(at)) return undefined;
	return Math.max(0, at - now);
}

/**
 * 第 `attempt` 次失败后要等多久（毫秒）。
 *
 * - 指数：`baseMs * 2^(attempt-1)`，封顶 `maxDelayMs`；
 * - 抖动：非 429 的退避乘上 [0.5, 1.5) 的随机因子，避免同一代里所有请求同时重试（惊群）；
 * - 429：`Retry-After` 优先，但**夹到 `afterCapMs`**，且不低于基数退避（Retry-After: 0
 *   不该变成"立刻再打一次"）。
 */
export function retryDelayMs(
	attempt: number,
	policy: RetryPolicy,
	retryAfterHeader?: string | null,
	random: () => number = Math.random,
	now: number = Date.now()
): number {
	const exponential = Math.min(policy.maxDelayMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
	const jittered = Math.min(
		policy.maxDelayMs,
		Math.max(1, Math.round(exponential * (0.5 + random())))
	);
	const after = parseRetryAfterMs(retryAfterHeader, now);
	if (after === undefined) return jittered;
	return Math.min(policy.afterCapMs, Math.max(after, policy.baseMs));
}
