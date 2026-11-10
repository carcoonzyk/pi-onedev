/**
 * 第 5 层：并发与网络（pi-onedev#176；决议 #168）。
 *
 * 分别呈现**活动/等待请求、连接池、队列深度与等待、me single-flight 命中、最近错误阶段与
 * attempts**——这五件事在决议 #168 §3 里被明确要求分开计量，混成一个"最近错误"会让
 * doctor 把"本地背压"读成"上游打了 N 次"。
 *
 * 数据源只有 `runtime.status` 的会话快照（daemon 侧真实账本）：doctor 不自己估。
 */
import type { SessionView } from "../status-view.js";
import type { ItemStatus, ProbeFact, RawItem } from "../types.js";
import { failureCodesOf, provenanceText } from "./provenance.js";

export interface RuntimeFacts {
	sessions: SessionView[] | null;
	statusError: { code: string | undefined; message: string } | null;
	daemonConnections: number | null;
	daemonActiveRequests: number | null;
	/** 本次 doctor 的 me 探针（它自己会写 `lastAuth` ⇒ 最近错误必须标注取样来源）。 */
	probe: ProbeFact;
}

function statusOf(facts: RuntimeFacts, item: RawItem): RawItem {
	if (facts.sessions === null) {
		return {
			...item,
			status: "NOT_RUN",
			detail: `未取到运行状态${facts.statusError === null ? "" : `（病因 ${facts.statusError.code ?? "?"}）`} —— 不猜数字`,
			hint: "daemon 运行状态不可读：先看 [UDS 与 daemon]",
		};
	}
	return item;
}

function worst(statuses: ItemStatus[]): ItemStatus {
	if (statuses.includes("FAIL")) return "FAIL";
	if (statuses.includes("WARN")) return "WARN";
	return "PASS";
}

export function runtimeItems(facts: RuntimeFacts): RawItem[] {
	const sessions = facts.sessions ?? [];
	const capacity = statusOf(facts, {
		id: "runtime.capacity",
		status: sessions.some((s) => (s.pool?.busyRejections ?? 0) > 0 || s.queue.waiting > 0)
			? "WARN"
			: "PASS",
		detail:
			sessions.length === 0
				? `daemon connections=${String(facts.daemonConnections ?? "<未知>")} · activeRequests=${String(facts.daemonActiveRequests ?? "<未知>")} · 无会话池（尚未准入）`
				: sessions
						.map((s) => {
							const pool = s.pool;
							const poolText =
								pool === null
									? "pool=<缺席>"
									: `pool: 建连${String(pool.connects)}/上游${String(pool.upstreamRequests)}/重试${String(pool.retries)}/拒${String(pool.busyRejections)}/closed=${String(pool.closed)}`;
							return `active=${String(pool?.activeRequests ?? 0)} · waiting=${String(s.queue.waiting)}/max${String(s.queue.maxWaiting)} · 排队等待合计=${String(s.queue.waitMsTotal)}ms · ${poolText}`;
						})
						.join(" | "),
		hint: sessions.some((s) => (s.pool?.busyRejections ?? 0) > 0)
			? "出现过 RUNTIME_BUSY（有界队列/等待预算）：doctor 只读，不调池参数"
			: "",
	});

	const meSessions = sessions.filter(
		(s) => s.me.upstreamAttempts + s.me.upstreamOk + s.me.cacheHits > 0
	);
	const me = statusOf(facts, {
		id: "runtime.me",
		status: meSessions.some((s) => s.me.upstreamAttempts > s.me.upstreamOk) ? "WARN" : "PASS",
		detail:
			sessions.length === 0
				? "尚无会话：没有 me 账本"
				: meSessions.length === 0
					? "本代尚未发生 me 调用（缓存命中/上游尝试均为 0）"
					: meSessions
							.map(
								(s) =>
									`me: 上游尝试=${String(s.me.upstreamAttempts)} · 成功=${String(s.me.upstreamOk)} · single-flight 命中=${String(s.me.cacheHits)}`
							)
							.join(" | "),
		hint: "命中 > 0 表示 no 额外上游请求（single-flight/近端缓存生效）；失败尝试计入尝试不记成功",
	});

	const failures = sessions
		.map((s) => s.lastAuth)
		.filter((auth): auth is NonNullable<SessionView["lastAuth"]> => auth !== null && !auth.ok);
	const closedFailures = sessions.reduce((sum, s) => sum + s.closeFailures, 0);
	const recent = statusOf(facts, {
		id: "runtime.recent-error",
		status: worst([
			failures.length > 0 ? "WARN" : "PASS",
			closedFailures > 0 ? "WARN" : "PASS",
			// 队列拒绝在容量项里已经报过；这里只关心"最近一次认证的阶段与 attempts"。
		]),
		detail: [
			failures.length === 0 && closedFailures === 0
				? "最近认证无失败记录"
				: failures.length === 0
					? "最近认证无失败记录"
					: failures
							.map(
								(a) =>
									`最近失败: code=${a.code ?? "?"} · phase=${a.phase ?? "?"} · attempts=${String(a.attempts ?? 0)} · at=${new Date(a.at).toISOString()}`
							)
							.join(" | "),
			closedFailures > 0 ? `代际回收失败=${String(closedFailures)}` : "",
			// 🔴 同一本账的第二个消费者：取样来源也必须在这里标注（W-2）。
			failures.length === 0 ? "" : provenanceText(facts.probe, failureCodesOf(sessions)),
		]
			.filter((part) => part !== "")
			.join(" · "),
		hint:
			closedFailures > 0
				? "代际回收失败的自由文本只在 daemon 日志里（已脱敏）；快照只给计数"
				: failures.length > 0
					? "按 code/phase 决定行动：credential ⇒ 修凭证；connect/response ⇒ 查网络或上游"
					: "",
	});
	return [capacity, me, recent];
}
