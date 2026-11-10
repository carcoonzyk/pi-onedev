/**
 * 报告成形点（pi-onedev#176）：**唯一**的 raw facts → DoctorReport 转换。
 *
 * 两件事在这里一次做完，别处都不许再做：
 *  1. **脱敏**：所有 detail / hint / notes 逐字过 `sanitizeCredential`（secret 清单 = 本次
 *     可解析到的 token / vaultKey 名）。渲染层因此永远拿不到含秘密的字符串 —— 脱敏不是
 *     "某条错误路径上的补丁"，而是所有字符串的唯一出口（决策 #170 §4）。
 *  2. **汇总**：总分三态与计数只在这里算一次（决策 #170 §3）。渲染层只负责排版；
 *     它一旦自己算一遍，文本与 JSON 就会各说各话。
 */
import { sanitizeCredential } from "../runtime/http-wire.js";
import {
	BASIC_READ_ITEM_ID,
	type DoctorItem,
	type DoctorReport,
	type DoctorSummary,
	type ItemStatus,
	type RawReport,
	type Verdict,
} from "./types.js";

/**
 * 总分三态（fail-closed）：
 *  - 基本认证读取（`upstream.me`）**不是 PASS** 或干脆缺席 ⇒ UNHEALTHY（决策 #170 §3 的
 *    唯一定义："默认账号无法完成基本认证读取"）；
 *  - 其余任何 WARN/FAIL/NOT_RUN ⇒ DEGRADED（部分能力受限，范围由具体项点名）；
 *  - 全 PASS ⇒ HEALTHY。
 */
function verdictOf(items: readonly DoctorItem[]): Verdict {
	const basic = items.find((item) => item.id === BASIC_READ_ITEM_ID);
	if (basic === undefined || basic.status !== "PASS") return "UNHEALTHY";
	if (items.some((item) => item.status !== "PASS")) return "DEGRADED";
	return "HEALTHY";
}

function summarize(items: readonly DoctorItem[]): DoctorSummary {
	const count = (status: ItemStatus): number => items.filter((i) => i.status === status).length;
	return {
		verdict: verdictOf(items),
		total: items.length,
		pass: count("PASS"),
		warn: count("WARN"),
		fail: count("FAIL"),
		notRun: count("NOT_RUN"),
	};
}

export function buildReport(raw: RawReport, secrets: readonly string[]): DoctorReport {
	const mask = (text: string): string => sanitizeCredential(text, secrets);
	const items: DoctorItem[] = raw.items.map((item) => ({
		id: item.id,
		status: item.status,
		detail: mask(item.detail),
		hint: mask(item.hint ?? ""),
	}));
	return {
		generatedAt: raw.generatedAt,
		account: mask(raw.account),
		server: mask(raw.server),
		configPath: raw.configPath,
		daemonStartedByDoctor: raw.daemonStartedByDoctor,
		items,
		notes: raw.notes.map(mask),
		summary: summarize(items),
	};
}
