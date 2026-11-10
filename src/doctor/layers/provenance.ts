/**
 * 会话账本的**取样来源**标注（pi-onedev#176 轮 2 / W-2）。
 *
 * 病史：doctor 的 `me` 探针走共享 daemon 会话，因此它自己会写这本账（`lastAuth` 与
 * me 缓存）。报告若只读账本、不标注来源，长跑 daemon 上就会出现自证其罪——
 * 报告写"最近认证=失败"，而那条失败正是本次体检造成的。
 *
 * 只做**归因标注**，不删历史事实（把账本藏起来是另一种失真）：
 *  - 探针跑过 ⇒ 明说样本取自探针之后；
 *  - 探针失败且账本里的病因码与探针同源 ⇒ 明说"可能由本探针产生"。用"可能"是因为会话
 *    账本是共享的，同一个码也可能来自并发调用；doctor 不做精确归因。
 */
import type { ProbeFact } from "../types.js";

export function provenanceText(
	probe: ProbeFact,
	failureCodes: ReadonlyArray<string | undefined>
): string {
	if (!probe.ran) return "";
	const attributed = !probe.ok && probe.code !== undefined && failureCodes.includes(probe.code);
	return attributed
		? "取样来源=本次 doctor 的 me 探针之后（该条失败可能由本探针产生）"
		: "取样来源=本次 doctor 的 me 探针之后（最近一条认证记录可能由本探针写入）";
}

/** 会话快照里"失败记录"的病因码（喂给 `provenanceText` 做归因，不做文案匹配）。 */
export function failureCodesOf(
	sessions: ReadonlyArray<{ lastAuth: { ok: boolean; code?: string } | null }>
): string[] {
	return sessions
		.filter(
			(session): session is { lastAuth: { ok: boolean; code?: string } } =>
				session.lastAuth !== null && !session.lastAuth.ok
		)
		.map((session) => session.lastAuth.code)
		.filter((code): code is string => code !== undefined);
}
