/**
 * HTTP 状态 → 信封 `ErrorCode` 的**唯一**映射（pi-onedev#181 轮 2；review P1-1 的连带发现）。
 *
 * ---------------------------------------------------------------------------
 * 为什么单独成模块
 * ---------------------------------------------------------------------------
 * 这条映射曾经有**两份**，而且给出不同答案：
 *  - `errors.ts` 的 `errorCodeFromStatus`：401/403→AUTH、406→STATE_TRANSITION、409→CONFLICT…；
 *  - `protocol/errors.ts` 的 `envelopeCode`：403→UPSTREAM、406/422→VALIDATION…
 *
 * 两份答案长期被"业务层重建 OneDevError 时丢掉 `code`"掩盖：工具信封只好按 status 重算，
 * 于是**直连**时 403 是 AUTH，而**经 daemon** 时 wire 上写着 UPSTREAM。本票让病因/码跟着
 * 重建点走之后，这个错码浮到信封上 —— `#65`「403 真无权限 ⇒ AUTH」当场爆红。
 *
 * 结论：状态 → code 只有一份判据（本文件），工具层与协议层都 import 它，不写第二份。
 *
 * 403 也归 AUTH（pi-onedev#73）：403 是**授权失败**（端点存在、身份没权限），与 404
 * （端点/资源不存在）是两条完全不同的行动路线（换账号 vs 换实例）。旧实现把 403 落进
 * UNKNOWN，调用方无法区分"无权限"与"未知失败"，只能重试——那是最贵的一种无知。
 */
import type { ErrorCode } from "./contract.js";

/**
 * 错误码**声明集合**（pi-onedev#216 ③；判据 = `#206` resolution 13562 §3「错误码封闭」）。
 *
 * = `ErrorCode` 联合的**运行时投影**：类型在编译期挡住「写一个新码」，本集合挡住
 * 「**返回**一个没声明过的码」（反射式字符串 / 类型断言 / 未来某个 classifyErrorCode 分支）。
 * 封闭**不禁止** `UNKNOWN`：classifyErrorCode 是启发式映射，新错误落 `UNKNOWN` 合法；
 * 封闭只保证「返回了没声明过的码」在 CI 立刻现形。
 *
 * 唯一性由下一条类型级哨兵保证：枚举加了成员却没进本集合 ⇒ **编译期**红，不必等守卫。
 */
export const DECLARED_ERROR_CODES = [
	"AUTH",
	"NOT_FOUND",
	"REF_AMBIGUOUS",
	"VALIDATION",
	"STATE_TRANSITION",
	"CONFLICT",
	"WIRE_HYGIENE",
	"UPSTREAM",
	"CANCELLED",
	"UNKNOWN",
] as const satisfies readonly ErrorCode[];

/** 类型级哨兵：`ErrorCode` 里**不在**声明集合内的成员（正常是 never）。 */
type MissingErrorCode = Exclude<ErrorCode, (typeof DECLARED_ERROR_CODES)[number]>;

/**
 * 编译期穷尽性证据：枚举增成员却没进 `DECLARED_ERROR_CODES` ⇒ 这里不是 true，tsc 红。
 * （导出是为了让守卫读它 —— 一个没人引用的常量挡不住任何人。）
 */
export const DECLARED_ERROR_CODES_ARE_EXHAUSTIVE: [MissingErrorCode] extends [never]
	? true
	: MissingErrorCode = true;

/** 某个码是否在声明集合内（工具信封「返回码封闭」判据的单一实现）。 */
export function isDeclaredErrorCode(code: string): boolean {
	return (DECLARED_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * 映射：401/403→AUTH、404→NOT_FOUND、400/422→VALIDATION、406→STATE_TRANSITION、
 * 409→CONFLICT、408/429→UPSTREAM、其余 ≥500→UPSTREAM、其余（含 undefined）→UNKNOWN。
 *
 * 🔴 pi-onedev#181 轮 3（review r2 / P1-2）：「统一成一份判据」**不得顺带改写既有分类**。
 * 协议层旧映射里 `422→VALIDATION`（服务端校验拒绝，如 `count > MAX_PAGE_SIZE`）与
 * `408/429→UPSTREAM`（传输超时 / 限流）都是有意的答案；本函数合并两套映射时把它们
 * 落进 `default`，于是"参数不合法"与"被限流"在信封上退化成"未知失败"——调用方据此
 * 只能无脑重试，而这两类恰恰**不该**无脑重试（前者改参数，后者退避）。
 *
 * 429 不单列 `RATE_LIMITED`：枚举增补要单独立项（本票只增 `CANCELLED`）；
 * 在现有枚举下"尊重 Retry-After 的重试由 daemon 内部完成、调用方读 UPSTREAM"是可接受的。
 * `test/protocol-codec.test.ts` 逐行钉住这三条（含 422/408/429）。
 */
export function errorCodeFromStatus(status: number | undefined): ErrorCode {
	switch (status) {
		case 401:
		case 403:
			return "AUTH";
		case 404:
			return "NOT_FOUND";
		case 400:
		case 422:
			return "VALIDATION";
		case 406:
			return "STATE_TRANSITION";
		case 409:
			return "CONFLICT";
		case 408:
		case 429:
			return "UPSTREAM";
		default:
			return status !== undefined && status >= 500 ? "UPSTREAM" : "UNKNOWN";
	}
}
