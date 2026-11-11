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

/** 映射：401/403→AUTH、404→NOT_FOUND、400→VALIDATION、406→STATE_TRANSITION、
 * 409→CONFLICT、≥500→UPSTREAM、其余（含 undefined）→UNKNOWN。 */
export function errorCodeFromStatus(status: number | undefined): ErrorCode {
	switch (status) {
		case 401:
		case 403:
			return "AUTH";
		case 404:
			return "NOT_FOUND";
		case 400:
			return "VALIDATION";
		case 406:
			return "STATE_TRANSITION";
		case 409:
			return "CONFLICT";
		default:
			return status !== undefined && status >= 500 ? "UPSTREAM" : "UNKNOWN";
	}
}
