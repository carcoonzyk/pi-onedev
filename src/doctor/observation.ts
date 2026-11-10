/**
 * 连接级观测的读取点（pi-onedev#176 验收项 1–3）。
 *
 * 为什么不是 `instanceof UdsOneDevClient`：doctor 与客户端可能来自不同的模块图（源码树 vs
 * 构建产物），跨图 `instanceof` 会假阴；而"有没有这个能力"是结构事实，按能力名判定才是
 * 正确的形态。能力缺席时返回 null —— 调用方必须**响亮地说出来**（FAIL），不能静默当成 0。
 *
 * 返回前做一次形状校验：`NaN`/`undefined` 混进报告等于把"没测到"写成"测到 NaN"。
 */
import type { ClientObservation } from "../uds/client.js";

export type { ClientObservation };

function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 从任意客户端读连接级观测；没有该能力 / 形状不合法 ⇒ null（调用方 fail-closed）。 */
export function readObservation(client: unknown): ClientObservation | null {
	if (typeof client !== "object" || client === null) return null;
	const fn = (client as { observation?: unknown }).observation;
	if (typeof fn !== "function") return null;
	let raw: unknown;
	try {
		raw = (fn as () => unknown).call(client);
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null) return null;
	const record = raw as Record<string, unknown>;
	const violations = finite(record.protocolViolations);
	const late = finite(record.evictedLateCount);
	if (violations === null || late === null) return null;
	if (typeof record.connected !== "boolean") return null;
	if (typeof record.evictedOverflowed !== "boolean") return null;
	const last = record.lastViolation;
	if (
		last !== null &&
		(typeof last !== "object" || typeof (last as ProtocolViolationLike).kind !== "string")
	)
		return null;
	return {
		connected: record.connected,
		protocolViolations: violations,
		lastViolation: last as ClientObservation["lastViolation"],
		evictedLateCount: late,
		evictedOverflowed: record.evictedOverflowed,
	};
}

interface ProtocolViolationLike {
	kind: string;
	detail: string;
	overflowPossible: boolean;
}

/** 违规的结构化描述（doctor 只读这几个字段，绝不解析 message 子串）。 */
export function describeViolation(violation: ClientObservation["lastViolation"]): string {
	if (violation === null) return "无";
	const kind =
		violation.kind === "unknown-response-id"
			? "不认识的响应 id"
			: violation.kind === "invalid-frame"
				? "帧畸形/超限"
				: violation.kind;
	const overflow = violation.overflowPossible
		? "淘汰窗口已溢出（可能含合法晚到帧）"
		: "淘汰窗口未溢出";
	return `${kind} · ${overflow} · ${violation.detail}`;
}
