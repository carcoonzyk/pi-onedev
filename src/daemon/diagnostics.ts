/**
 * 代际回收诊断 → daemon 日志事件的**唯一映射点**（pi-onedev#174 轮 3 / P1-1）。
 *
 * 病史（轮 2 reviewer 的原子变异）：生产消费者②（store → daemon log）此前只是
 * `runtime.ts` 里的一个内联对象字面量，守卫只判"属性名 `onDiagnostic` 出现过"。
 * 于是把回调体换成 `onDiagnostic: () => {},`（TSC 通过、属性名仍在）⇒ 三个可能覆盖到
 * 的行为用例 18/18 全绿，而"agent.close() 失败零诊断"这个用户可见缺陷原样回归。
 *
 * 结论：映射本身必须是**可被单测直接调用**的一个函数，而不是一个只能靠文本存在性
 * 判定的字面量。`runtime.ts` 只负责 `onDiagnostic: sessionDiagnostic(log)` 这一次组合，
 * 组合的精确形态由 census 守卫逐字钉住（`pool-wiring.guard`），映射的行为由
 * `test/daemon-session-diagnostic.test.ts` 直接调用它钉住（两条缺一不可）。
 *
 * 载荷只含非秘密事实（kind/scopeKey/generation/detail 原文）；`log` 已由 daemon 侧
 * SecretSink 脱敏，本函数不再二次改写 detail —— 改写会让"诊断说了什么"变得不可核对。
 */
import type { SessionDiagnostic } from "../sessions/model.js";
import type { DiagnosticLogger } from "./log.js";

/** 事件名单独成常量：改名/拼错会同时打红映射单测与 census。 */
export const SESSION_DIAGNOSTIC_EVENT = "session-diagnostic";

export function sessionDiagnostic(log: DiagnosticLogger): (diag: SessionDiagnostic) => void {
	return (diag): void => {
		log(SESSION_DIAGNOSTIC_EVENT, {
			kind: diag.kind,
			scopeKey: diag.scopeKey,
			generation: diag.generation,
			detail: diag.detail,
		});
	};
}
