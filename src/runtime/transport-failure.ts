/**
 * 传输失败 → 对外 `OneDevError` 的唯一装配点（pi-onedev#174）。
 *
 * ---------------------------------------------------------------------------
 * 为什么必须是独立文件
 * ---------------------------------------------------------------------------
 * `error.ts` 依赖 `failure.ts` 的 `FailureCause` 类型，所以 `failure.ts` 不能反过来
 * 静态 import `OneDevError`（dpdm 会把 type 导入也判成环，见 check:deep）。本文件只被
 * client.ts 使用，把"两种来源"的归一放在这里，两条依赖都是单向的：
 *   error.ts → failure.ts ；transport-failure.ts → {error.ts, failure.ts} → client.ts
 *
 * ---------------------------------------------------------------------------
 * 两条来源必须分开处理，否则 W4 的病因会被洗掉
 * ---------------------------------------------------------------------------
 *  1. **池已经归因过的失败**（`RUNTIME_BUSY`、重试耗尽后的传输病因、真实 attempts）：直接
 *     保留它的 code/phase/attempts，只补脱敏——重新 classify 会把 attempts 洗回 1，让 doctor
 *     看不出"试了 3 次才失败"，于是"有界重试"在诊断面上等于没发生。
 *  2. 裸 fetch 失败（Direct 路径，或池未包装的异常）：走 classifyTransportCause，attempts=1。
 */
import { OneDevError } from "./error.js";
import { type FailureCause, classifyTransportCause } from "./failure.js";

export interface TransportFailureContext {
	method: string;
	url: string;
	mask: (text: string) => string;
	/** 裸异常时的兜底尝试数（池已归因的失败用它自己携带的 attempts）。 */
	attempts?: number;
}

export function wrapTransportFailure(err: unknown, ctx: TransportFailureContext): OneDevError {
	if (err instanceof OneDevError && err.cause !== undefined) {
		const cause: FailureCause = { ...err.cause, message: ctx.mask(err.cause.message) };
		return new OneDevError(ctx.mask(err.message), err.status, err.translated, {
			...(err.code === undefined ? {} : { code: err.code }),
			...(err.hint === undefined ? {} : { hint: err.hint }),
			cause,
		});
	}
	const detail = err instanceof Error ? err.message : String(err);
	const message = ctx.mask(`request failed (${ctx.method} ${ctx.url}): ${detail}`);
	return new OneDevError(message, undefined, false, {
		cause: classifyTransportCause(err, {
			attempts: ctx.attempts ?? 1,
			redact: (text) => ctx.mask(text),
		}),
	});
}
