/**
 * Issue **密级（confidential）** 读改写面（pi-onedev#66）。
 *
 * REST：`POST /issues/{id}/confidential`，**实体体就是那个布尔值本身**。
 *
 * ---------------------------------------------------------------------------
 * 一手实测（2026-10-26，www.onedev.test，经本插件自己的 OneDevClient）
 * ---------------------------------------------------------------------------
 * 对 `pi-onedev#66` 依次尝试三种载荷形态（`content-type: application/json`）：
 *   - `body: true`（JSON 标量） → 成功：回读 `confidential:true`，再 `body:false` 复原成功
 *   - （证据脚本 probing 的顺序决定了标量先中，故其余形态未再尝试）
 * 之后**显式回读**确认已恢复 `confidential:false`，未在实例上留下状态变更。
 *
 * ## 为什么每个写入都要回读
 * `POST` 返回 200 **不等于**状态真的变了（服务端审计/权限/工作流都可能让变更落空）。
 * 密级是安全属性：报"置密成功"却仍是公开，是最坏的一类假成功。故本模块的写路径一律
 * **写后回读**，不匹配就响亮失败（`UPSTREAM`），绝不返回 `changed:true` 假象。
 *
 * ## 不覆盖（本票边界）
 * 定向授权面（`POST /issue-authorizations`、`GET /issues/{id}/authorizations`）**不在本票**：
 * lane 任务把 #66 收敛为"密级读写"；授权白名单管理另立票（见工单评论的残留登记）。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import type { Issue } from "../types.js";

export interface ConfidentialState {
	id: number;
	number?: number;
	ref?: string;
	/** 写入后的**回读**结果（不是请求参数的回显）。 */
	confidential: boolean;
	/** 本次是否真的发生了变更（已是目标态 ⇒ false，且没有发写请求）。 */
	changed: boolean;
}

/** 入参形状校验（导出给 create/update 做**发请求之前**的前置校验）。 */
export function assertConfidentialFlag(value: unknown): boolean {
	if (typeof value !== "boolean")
		throw new OneDevError(
			`confidential 只接受布尔值（实际 ${Array.isArray(value) ? "array" : typeof value}）`,
			undefined,
			true,
			{ code: "VALIDATION", hint: "要置密传 confidential:true；要解除传 confidential:false" }
		);
	return value;
}

/** 回读校验：写入未生效（或落成别的值）⇒ 响亮失败，绝不假报成功。 */
async function readBack(cli: OneDevClient, id: number, expected: boolean): Promise<boolean> {
	const wire = await cli.get<Issue>(`/issues/${id}`);
	const actual = wire?.confidential === true;
	if (actual !== expected)
		throw new OneDevError(
			`密级写入未生效：期望 confidential=${expected}，回读为 ${actual}（工单 id ${id}）`,
			undefined,
			true,
			{
				code: "UPSTREAM",
				hint: "服务端可能拒绝了本次变更（权限/审计/工作流）；请用 get 回读确认当前密级后再重试",
			}
		);
	return actual;
}

/** 按内部 id 置密/解密（内部 id 是 create 链路上手头就有的东西，免一次 ref 解析）。 */
export async function setConfidentialById(
	cli: OneDevClient,
	id: number,
	confidential: boolean
): Promise<ConfidentialState> {
	const target = assertConfidentialFlag(confidential);
	const before = await cli.get<Issue>(`/issues/${id}`);
	if (before?.confidential === target) return { id, confidential: target, changed: false };
	await cli.post(`/issues/${id}/confidential`, target);
	const actual = await readBack(cli, id, target);
	return { id, confidential: actual, changed: true };
}
