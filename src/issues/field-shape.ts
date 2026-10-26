/**
 * `fields` 的**客户端形状校验**（pi-onedev#61；零 HTTP，必须在任何 REST 之前跑）。
 *
 * 只挡两类形态，其余一律放行让服务端说话（服务端才是枚举池/allowEmpty 的权威）：
 *
 *  1. **发出去必然错**：空对象、空字段名、非法值类型（对象/嵌套数组/数字数组）。
 *  2. **发出去必然静默**：`null` / `undefined`。这是本文件存在的主要理由 ——
 *     服务端 `FieldUtils.getFieldValues` 只认 `String` 与 `Collection`：
 *     ```java
 *     if (entry.getValue() instanceof String) values.add((String) entry.getValue());
 *     else if (entry.getValue() instanceof Collection) values.addAll(...);
 *     // 其余（含 null）⇒ values 保持空 ⇒ convertToObject([]) ⇒ 值被"清空"或被忽略
 *     ```
 *     也就是说 `{"Priority": null}` 在客户端看起来像"写了个空值"，在服务端是**什么都不写**
 *     —— 一个没有任何回执的静默无操作。宁可在这里响亮失败。
 *
 * 反过来，`[]`（空数组）**放行**：那是"清空该字段"的显式意图，允不允许由字段的
 * `allowEmpty` 决定，服务端会给出含字段名与枚举池的 400（见 `./field-errors.ts`）。
 */

import { fieldValidation } from "./field-errors.js";

/** 把值的形态说清楚（错误文案用；不进 JSON）。 */
function describeValue(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return `数组(${value.length})`;
	return typeof value;
}

/** `fields` 的客户端形状校验；失败即抛 `VALIDATION`（调用方零 HTTP）。 */
export function assertFieldsShape(fields: unknown): asserts fields is Record<string, unknown> {
	if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
		throw fieldValidation(
			`fields 必须是对象（形如 {"Type":["Bug","wayfinder"]}），实际是 ${describeValue(fields)}`,
			'onedev_act({action:"schema", schemaAction:"fields"}) 可读出本实例的字段池与枚举值'
		);
	}
	const entries = Object.entries(fields as Record<string, unknown>);
	if (entries.length === 0) {
		throw fieldValidation(
			"fields 是空对象：一次字段写入都没发生（静默无操作形态）。要写字段请给出至少一个键，否则直接省略 fields",
			'onedev_act({action:"schema", schemaAction:"fields"}) 可读出本实例的字段池与枚举值'
		);
	}
	for (const [name, value] of entries) {
		if (name.trim().length === 0) {
			throw fieldValidation("fields 里有空的字段名", "字段名用 display name（如 Type / Priority）");
		}
		if (value === undefined || value === null) {
			throw fieldValidation(
				`字段「${name}」的值是 ${value === null ? "null" : "undefined"}：服务端只认 String/Collection，其余（含 null）会被当成"未提供"而不是"清空"（=静默无操作）。要清空多值字段请显式传 []（该字段需 allowEmpty=true）`,
				"别用 null 清空字段；清空语义请用 [] 并在服务端拒绝时读 hint 的 allowEmpty 说明"
			);
		}
		if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item !== "string" || item.trim().length === 0) {
					throw fieldValidation(
						`字段「${name}」是数组，元素必须是**非空字符串**（实际含 ${describeValue(item)}）。多值字段形如 {"${name}":["a","b"]}`,
						"多值字段的值是字符串数组；单值字段直接写字符串"
					);
				}
			}
			continue;
		}
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
			throw fieldValidation(
				`字段「${name}」的值类型不支持：只接受 string / number / boolean / string[]，实际是 ${describeValue(value)}`,
				"字段值必须是标量或字符串数组"
			);
		}
	}
}
