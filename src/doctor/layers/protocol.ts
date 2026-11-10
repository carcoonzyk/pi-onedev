/**
 * 协议观测层（pi-onedev#176 验收项，W2/W4 移交）。
 *
 * 三件事实**分开**呈现，一项都不许合并（#176：「被合并或漏报任一项 ⇒ 验收不通过」）：
 *  - `protocol.violations`   —— 协议违规计数 + 最近一条违规的结构化原因；
 *  - `protocol.evicted-late` —— **被挤出保留窗口后仍属合法**的晚到帧分账（不是违规）；
 *  - `protocol.evicted-overflowed` —— 窗口溢出状态（单向 latch）。
 *
 * 违规 > 0 且窗口已溢出 ⇒ WARN 而不是 FAIL：溢出后计数**可能**含合法晚到帧，把它判死
 * 等于把正常的长命连接误报成协议损坏（这正是 #176 要消灭的口径）。
 */
import { type ClientObservation, describeViolation } from "../observation.js";
import type { RawItem } from "../types.js";

export interface ProtocolFacts {
	observation: ClientObservation | null;
}

export function protocolItems(facts: ProtocolFacts): RawItem[] {
	const observation = facts.observation;
	if (observation === null) {
		const hint = "doctor 需要 UDS 生产客户端（决定 #170 §4：复用业务客户端，不另建旁路）";
		return [
			{
				id: "protocol.violations",
				status: "FAIL",
				detail: "客户端不提供连接级观测（没有 observation()）",
				hint,
			},
			{ id: "protocol.evicted-late", status: "NOT_RUN", detail: "随协议观测缺席", hint },
			{ id: "protocol.evicted-overflowed", status: "NOT_RUN", detail: "随协议观测缺席", hint },
		];
	}
	if (!observation.connected) {
		const hint = "daemon/socket 层先恢复（见上面 [UDS 与 daemon] 段）";
		return [
			{ id: "protocol.violations", status: "NOT_RUN", detail: "本次会话未建立连接", hint },
			{ id: "protocol.evicted-late", status: "NOT_RUN", detail: "本次会话未建立连接", hint },
			{ id: "protocol.evicted-overflowed", status: "NOT_RUN", detail: "本次会话未建立连接", hint },
		];
	}
	const overflow = observation.evictedOverflowed;
	const violations: RawItem =
		observation.protocolViolations === 0
			? {
					id: "protocol.violations",
					status: "PASS",
					detail: "本次 doctor 会话连接：0 次协议违规",
					hint: "",
				}
			: {
					id: "protocol.violations",
					status: overflow ? "WARN" : "FAIL",
					detail: `本次 doctor 会话连接：${String(observation.protocolViolations)} 次协议违规 · 最近：${describeViolation(observation.lastViolation)}`,
					hint: overflow
						? "窗口溢出后该计数可能含合法晚到帧（可能性，非精确归因）；先看 protocol.evicted-overflowed 再判定"
						: "帧层已被判违规：查 daemon 与客户端版本/帧上限（major 兼容性见 [UDS 与 daemon]）",
				};
	const late: RawItem =
		observation.evictedLateCount === 0
			? {
					id: "protocol.evicted-late",
					status: "PASS",
					detail: "被挤出保留窗口后仍属合法的晚到帧：0 次（与违规分账）",
					hint: "",
				}
			: {
					id: "protocol.evicted-late",
					status: "WARN",
					// 🔴 口径（轮 2 / P2-2）：计数发生在 id 已被挤出 `voided` 之后（`lateAfterEviction`），
					// 说成"窗口内"与机制相反 —— 这些帧早已不在保留窗口里，只是仍然合法。
					detail: `被挤出保留窗口后仍属合法的晚到帧：${String(observation.evictedLateCount)} 次（原 id 已不在保留窗口内，帧本身仍合法）`,
					hint: "长命连接 + 取消风暴的常见形态；若同时频繁取消，可关注调用侧取消时机",
				};
	const overflowItem: RawItem = overflow
		? {
				id: "protocol.evicted-overflowed",
				status: "WARN",
				detail: "淘汰窗口已溢出（单向 latch）：两层窗口都丢过 id",
				hint: "此后 protocolViolations **可能**含合法晚到帧；该状态是 latch，不反映当前窗口占用",
			}
		: {
				id: "protocol.evicted-overflowed",
				status: "PASS",
				detail: "淘汰窗口未溢出（两层窗口均未丢过 id）",
				hint: "",
			};
	return [violations, late, overflowItem];
}
