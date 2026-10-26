/**
 * 工单**字段**（fields）写通道（pi-onedev#61；字段清单的唯一来源见 ./known-fields.ts）。
 *
 * 拒绝信封在 `./field-errors.ts`（判据来源不同，见该文件头注）。
 *
 * ---------------------------------------------------------------------------
 * 一手端点事实（server-core `rest/resource/IssueResource` + `field/FieldUtils`）
 * ---------------------------------------------------------------------------
 * | 面 | 端点 | 语义 |
 * | --- | --- | --- |
 * | 建档 | `POST /issues`（payload 的 `fields` 键） | `FieldUtils.getFieldValues(subject, project, data.fields)` |
 * | 改字段 | `POST /issues/{id}/fields` | **整体替换**该字段值（不是 PATCH；不触碰 title/description） |
 * | 回读 | `GET /issues/{id}/fields` | 字段值的单一真相源 |
 *
 * ## 为什么写完必须回读
 * `POST /issues/{id}/fields` 回 `200` 但值没变，在客户端**完全不可观测**
 * （`#66` 密级"200 但没变"的同形事故）。所以写后必回读，逐字段做**集合相等**比较，
 * 不等 ⇒ 响亮失败。用集合（去重 + 排序）而不是数组顺序：协议没承诺顺序，钉顺序只会
 * 造出假红。
 *
 * ## 为什么标量/数组都要认
 * 实测（本票）：对 `allowMultiple=true` 的字段写**标量字符串**服务端照收，回读是
 * 单元素数组。所以比较两侧都归一成字符串集合 —— 不归一就会把"服务端把标量收成数组"
 * 误判成写入失败。
 */

import type { OneDevClient } from "../client.js";
import {
	type FieldValues,
	SCHEMA_HINT,
	fieldValidation,
	fieldWriteFailure,
} from "./field-errors.js";
import { assertFieldsShape } from "./field-shape.js";
import { getIssueFields } from "./read.js";

export type { FieldValues } from "./field-errors.js";

/** 把写入值 / 回读值归一成**可比集合**（去重 + 排序 + 标量→单元素）。 */
export function fieldValueSet(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value)) return [...new Set(value.map((v) => String(v)))].sort();
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return [String(value)];
	}
	return [JSON.stringify(value)];
}

export interface FieldMismatch {
	name: string;
	expected: string[];
	actual: string[];
}

/** 逐字段比较"写了什么"与"回读到什么"；返回不等项（空数组 = 全部匹配）。 */
export function compareFieldReadback(
	written: FieldValues,
	readback: Record<string, unknown>
): FieldMismatch[] {
	const out: FieldMismatch[] = [];
	for (const [name, value] of Object.entries(written)) {
		const expected = fieldValueSet(value);
		const actual = fieldValueSet(readback[name]);
		if (expected.join("\u0000") !== actual.join("\u0000")) out.push({ name, expected, actual });
	}
	return out;
}

/** 人类可读的不一致明细（两处调用共用一份措辞）。 */
function mismatchDetail(mismatches: FieldMismatch[]): string {
	return mismatches
		.map((m) => `「${m.name}」期望 [${m.expected.join(",")}] / 回读 [${m.actual.join(",")}]`)
		.join("；");
}

/** 只保留写入涉及的键（响应里不回吐 Assignees 之类的噪声）。 */
function pickWritten<T>(readback: Record<string, T>, names: string[]): Record<string, T> {
	const out: Record<string, T> = {};
	for (const name of names) {
		if (readback[name] !== undefined) out[name] = readback[name];
	}
	return out;
}

export interface FieldsWriteResult {
	/** 回读得到的**实际**字段值（只含本次写入的键）。 */
	fields: Record<string, unknown>;
	/** 本次写入的字段名（按调用方给出的顺序）。 */
	changed: string[];
}

/**
 * `POST /issues/{id}/fields`：**整体替换**给定字段的值，写后回读逐字段校验。
 *
 * 失败语义：服务端拒绝 ⇒ `fieldWriteFailure` 的结构化信封（`VALIDATION`）；
 * `200` 但回读不等 ⇒ 同样响亮失败。
 */
export async function writeIssueFields(
	cli: OneDevClient,
	internalId: number,
	fields: FieldValues
): Promise<FieldsWriteResult> {
	// 双保险：调用方（createIssue / updateIssue）已在**零 HTTP** 前校验过形状；
	// 本函数是导出的写入口，自己再守一道（幂等，不产生额外请求）。
	assertFieldsShape(fields);
	try {
		await cli.post(`/issues/${internalId}/fields`, fields);
	} catch (err) {
		throw await fieldWriteFailure(cli, fields, err);
	}
	const readback = await getIssueFields(cli, internalId);
	const mismatches = compareFieldReadback(fields, readback);
	if (mismatches.length > 0) {
		throw fieldValidation(
			`字段写入返回成功但**回读不一致**（写入被静默丢弃）：${mismatchDetail(mismatches)}`,
			`服务端 200 ≠ 值已落地。请用 onedev_issue({action:"get", method:"get_fields"}) 复核当前值；${SCHEMA_HINT}`
		);
	}
	return { fields: pickWritten(readback, Object.keys(fields)), changed: Object.keys(fields) };
}

export interface CreateFieldsOutcome {
	/** 回读到的实际值（只有回读成功才带）。 */
	fields?: Record<string, unknown>;
	/** 建档成功但字段回读不一致/失败时的显式告警（绝不静默）。 */
	fieldsWarning?: string;
}

/**
 * 建档侧的字段**回读核验**。
 *
 * 建档的字段写入发生在 `POST /issues` 内部：服务端**先校验再建单**，校验失败时票都没建
 * （由 `createIssue` 的错误路径处理）。一旦票已经建出来，它就是既成事实 —— 此时回读不一致
 * 只能**告警**，不能让调用方以为"建单失败"（`#66` 密级同款判据）。
 */
export async function verifyCreatedFields(
	cli: OneDevClient,
	internalId: number,
	fields: FieldValues
): Promise<CreateFieldsOutcome> {
	try {
		const readback = await getIssueFields(cli, internalId);
		const picked = pickWritten(readback, Object.keys(fields));
		const mismatches = compareFieldReadback(fields, readback);
		if (mismatches.length === 0) return { fields: picked };
		return {
			fields: picked,
			fieldsWarning: `工单已创建，但字段回读不一致：${mismatchDetail(mismatches)}`,
		};
	} catch (err) {
		const raw = err instanceof Error ? err.message : String(err);
		return {
			fieldsWarning: `工单已创建，但字段回读失败（无法确认写入落地）：${raw.slice(0, 200)}`,
		};
	}
}
