/**
 * 统一错误类型（pi-onedev#171 从 `src/client.ts` 抽出）。
 *
 * 为什么单独一层：`OneDevError` 被 ~50 处 import（`errors.ts` 的翻译层、工具层信封、
 * 各业务模块的 details），它必须与 HTTP 传输实现解耦——W2 的 UDS 客户端也要抛同一个
 * 类型，否则工具层信封与 `translateError` 会分裂成两套。分层顺序：
 * `contract ← failure ← error ← http-wire ← client`。
 *
 * 🔴 兼容红线：**报错文案逐字不变**。`errorEnvelope()` 的输出仍是
 * `{status, code, message, hint?}` 四键（`test/error-envelope.test.ts` 用 `toEqual` 钉死；
 * 有 hint 才有 hint 键）。本轮唯一新增的是**可选** `cause`：它通过 `err.cause` 暴露，
 * 供 W6 doctor / W2 结构化错误使用，**绝不进入信封**（信封是给调用方分支的稳定面）。
 */

import type { ErrorCode } from "./contract.js";
import type { FailureCause } from "./failure.js";

export interface OneDevErrorOptions {
	code?: ErrorCode;
	hint?: string;
	/**
	 * 结构化病因（决议 #168「错误保留结构化 cause：code、phase、脱敏 message、attempts」）。
	 * 只挂在错误对象上，不进 `errorEnvelope()`——信封形状是对外契约，cause 是诊断面。
	 */
	cause?: FailureCause;
	/**
	 * 调用方的**机器可读分支面**（pi-onedev#193）：例如评论两阶段写的 `applied` 三态。
	 *
	 * 🔴 不进 wire 四键信封：`serializeError` 的 `{code,message,status?,hint?}` 是协议契约
	 * （`test/protocol-codec.test.ts` 钉死键集合）。故 `details` 只在**进程内**的工具结果上
	 * 出现（`run()` 把它拼进 `details` 字段）：业务操作跑在工具进程里，不跨 UDS。
	 */
	details?: Record<string, unknown>;
}

/**
 * 🔴 字段可变性就是 pi-onedev#181 轮 5 的**结构性守卫**（见 `errors.ts` 的 `translateInPlace`）。
 *
 * 分两族：
 *  - **病因/事实**（`status` / `code` / `cause`）：`readonly` —— 构造之后谁都写不了。
 *    翻译层只能改呈现层，于是"翻译后重抛"**不可能**把 cause/code 写丢（r1–r4 四次逃逸
 *    的共同病灶是"重建一个新对象、只搬文案"）。
 *  - **呈现层**（`message` / `translated` / `hint`）：可变 —— 原地翻译改的就是这三个。
 */
export class OneDevError extends Error {
	readonly status: number | undefined;
	/** R2 #14: true when `message` is already foolproof-translated — batch paths must not run translateError again. */
	translated: boolean;
	/** vNext: machine-readable classification (optional; derived from status at envelope time when absent). */
	readonly code?: ErrorCode;
	/** vNext: actionable follow-up hint, surfaced alongside message in tool envelopes. */
	hint?: string;
	/** pi-onedev#171: 结构化病因（可观测；不参与信封）。 */
	readonly cause?: FailureCause;
	/**
	 * 调用方的机器可读分支面（`applied` 三态等）。**可变**——与 `message` / `hint` 同族：
	 * 补偿站点要在**同一个错误对象**上原地标注三态（重建对象会把 `cause`/`code` 写丢）。
	 */
	details?: Record<string, unknown>;

	constructor(message: string, status?: number, translated = false, opts?: OneDevErrorOptions) {
		super(message);
		this.name = "OneDevError";
		this.status = status;
		this.translated = translated;
		this.code = opts?.code;
		this.hint = opts?.hint;
		if (opts?.cause) this.cause = opts.cause;
		if (opts?.details) this.details = opts.details;
	}
}
