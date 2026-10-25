/**
 * **能力闸门**半边（pi-onedev#65 / #73）：406 不是"失败"，是"这台实例没这个能力"。
 *
 * 一手事实（server-core）：`own-estimated-time` / `issue-works` 与项目时间跟踪都挂在
 * 企业订阅上（`@SubscriptionRequired`），无订阅实例回 **406**；而真正的**无权限**是
 * **403**。两者行动路线完全不同（找管理员订阅 vs 换账号/加角色），因此：
 *   - 可归因的 406 ⇒ {@link CapabilityGap}（`{ok:false, diagnosis:"unavailable", missing:[…]}`）
 *   - 其余异常（含 403/404）⇒ 原样抛出，继续走结构化错误信封；
 *   - **说不出缺哪个能力的 406 不归因**（返回 null），绝不臆造。
 *
 * 端点探测（403/404/406 的可辨分类器）在 ./capability-probe.ts。
 */

import { OneDevError } from "./client.js";

/** 能力缺口（406）里可识别的实例能力。 */
export type InstanceCapability = "subscription" | "project-time-tracking";

export interface CapabilityGap {
	ok: false;
	diagnosis: "unavailable";
	httpStatus: number;
	message: string;
	/** 由服务端原话识别出的缺口；识别不出即为空数组（不臆造）。 */
	missing: InstanceCapability[];
	hint: string;
}

/** 缺口 → 可执行提示（每一条都点名该找谁开）。 */
function capabilityHint(missing: readonly InstanceCapability[]): string {
	const parts: string[] = [];
	if (missing.includes("subscription"))
		parts.push(
			"该实例未启用 OneDev 企业订阅——工时/预估工时/时间跟踪是订阅特性（服务端 @SubscriptionRequired）。这不是插件缺陷：请让实例管理员激活订阅，或改用评论留痕记录工时。"
		);
	if (missing.includes("project-time-tracking"))
		parts.push("项目未开时间跟踪：项目 Settings → Issue Management → Time Tracking 勾选后重试。");
	if (parts.length === 0) parts.push("服务端以 406 拒绝了该请求，但未给出可归因的能力缺口。");
	return parts.join(" ");
}

/**
 * 把 406 翻译成**能力缺口结论**（而非"失败"）。
 * `allowed` 限定本次调用可归因的能力集：不在集内的 406 一律返回 null，
 * 交回普通错误信封（避免把「迭代不在项目层级里」这类参数错误伪装成能力缺口）。
 */
function capabilityGapFromError(
	err: unknown,
	allowed: readonly InstanceCapability[]
): CapabilityGap | null {
	const status = err instanceof OneDevError ? err.status : undefined;
	if (status !== 406) return null;
	const message = err instanceof Error ? err.message : String(err);
	const missing: InstanceCapability[] = [];
	if (/subscription/i.test(message) && allowed.includes("subscription"))
		missing.push("subscription");
	if (/time[\s-]?tracking/i.test(message) && allowed.includes("project-time-tracking"))
		missing.push("project-time-tracking");
	// 说不出哪个能力缺就别冒充"能力缺口"——那只是又一个含糊的失败。
	if (missing.length === 0) return null;
	return {
		ok: false,
		diagnosis: "unavailable",
		httpStatus: 406,
		message: message.slice(0, 300),
		missing,
		hint: capabilityHint(missing),
	};
}

/**
 * 执行一次可被能力闸门拦下的写操作：406 且可归因 ⇒ 返回缺口结论；其余异常原样抛出
 * （403/404 必须继续走错误信封，否则"无权限"会被伪装成"没这功能"）。
 */
export async function withCapability<T>(
	fn: () => Promise<T>,
	allowed: readonly InstanceCapability[]
): Promise<T | CapabilityGap> {
	try {
		return await fn();
	} catch (err) {
		const gap = capabilityGapFromError(err, allowed);
		if (gap) return gap;
		throw err;
	}
}
