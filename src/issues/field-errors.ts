/**
 * 字段写入被服务端拒绝时的**结构化信封**（pi-onedev#61，从 `./fields.ts` 拆出）。
 *
 * 拆出的理由不是行数，而是**判据来源不同**：`fields.ts` 管"怎么把值写进去并回读核验"，
 * 本文件管"服务端说不的时候，怎么把一句英文长文变成 agent 能照着改的信封"。
 * 两者唯一的耦合是 `FieldValues`（写入意图的形状）。
 *
 * ---------------------------------------------------------------------------
 * 三种实测拒绝形态（本文件正则的**唯一**来源；不是从文档推的）
 * ---------------------------------------------------------------------------
 *  1. 值不在枚举池：`400` + JSON 字符串体 `"Invalid choice values: [xxx]"`
 *     —— **不含字段名**，所以插件必须自己认领（见 {@link culpritFields}）
 *  2. 值空了但 `allowEmpty=false`：`400` + 明文
 *     `Invalid fields: <字段名> (value must not be empty, and should take one or more of: a, b, c)`
 *     —— 含字段名**和**枚举池（服务端自己就把可选值给了）
 *  3. 字段不存在：`406` + 明文 `Undefined field: NoSuchField`
 *
 * 形态 3 是 **406**，而 `errors.ts` 的 `errorCodeFromStatus` 把 406 归 `STATE_TRANSITION`
 * （那是状态流转的语义）⇒ 字段写入的拒绝必须**显式**盖 `VALIDATION` 码，
 * 不能让状态码映射把它抢走（否则调用方会去补 promptFields，方向完全错）。
 *
 * 判据 fail-open：不是这三种形态就返回 false，调用方退回通用 `translateError`
 * —— 绝不把标题/正文的普通 400 改写成"字段错了"（`#69` prompt-fields 的同一条纪律）。
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { translateError } from "../errors.js";
import { type SchemaFieldsResult, schemaFields } from "../schema.js";

/** 调用方给出的字段写入意图（键 = 字段 display name，值 = 标量或标量数组）。 */
export type FieldValues = Record<string, unknown>;

/** 自省不通时指路：字段池与枚举值不要靠猜。 */
export const SCHEMA_HINT =
	'onedev_act({action:"schema", schemaAction:"fields"}) 可读出本实例的字段池与枚举值';

/** 稳定 `VALIDATION` 码 + 可执行 hint 的字段类错误。 */
export function fieldValidation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** `Undefined field: NoSuchField`（406）。 */
const UNDEFINED_FIELD_RE = /Undefined field:\s*([^,;()]+)/i;
/** `Invalid fields: <字段名> (value must not be empty, …)`（400，可含多个字段名）。 */
const INVALID_FIELDS_RE = /Invalid fields?:\s*([^(]+)/i;
/** `Invalid choice values: [a, b]`（400，**不含字段名**）。 */
const INVALID_VALUES_RE = /Invalid choice values?:\s*\[?([^\]]*)\]?/i;
const EMPTY_VALUE_RE = /value must not be empty/i;

/** 文案是不是**字段写入**类拒绝（三种实测形态之一）。 */
export function isFieldRejection(message: string): boolean {
	return (
		UNDEFINED_FIELD_RE.test(message) ||
		INVALID_FIELDS_RE.test(message) ||
		INVALID_VALUES_RE.test(message)
	);
}

/** 文案里点名了哪些字段（顺序即出现顺序，去重）。 */
function fieldsNamedIn(message: string): string[] {
	const out: string[] = [];
	const undefinedHit = UNDEFINED_FIELD_RE.exec(message);
	if (undefinedHit) out.push(undefinedHit[1].trim());
	const invalidHit = INVALID_FIELDS_RE.exec(message);
	if (invalidHit) {
		for (const raw of invalidHit[1].split(",")) {
			const name = raw.trim();
			if (name.length > 0 && !out.includes(name)) out.push(name);
		}
	}
	return out.filter((n) => n.length > 0);
}

/** 文案里点名的非法值（形态 1 的唯一线索）。 */
function invalidValuesIn(message: string): string[] {
	const hit = INVALID_VALUES_RE.exec(message);
	if (!hit) return [];
	return hit[1]
		.split(",")
		.map((s) => s.trim().replace(/^["']|["']$/g, ""))
		.filter((s) => s.length > 0);
}

/**
 * 认领"是哪个字段被拒"：
 *  1. 服务端文案点名了 ⇒ 用它的（最权威）；
 *  2. 没点名（形态 1）⇒ 只有**写在本次请求里**的键才可能是罪魁：
 *     - 只有一个键 ⇒ 就是它；
 *     - 多个键 ⇒ 用 schema 自省筛出"写了但实例里根本没这个字段"的那个；
 *       筛不出来就**不编造**，把本次写的键全列出来。
 */
function culpritFields(
	message: string,
	written: FieldValues,
	catalog: SchemaFieldsResult | null
): string[] {
	const named = fieldsNamedIn(message);
	if (named.length > 0) return named;
	const keys = Object.keys(written);
	if (keys.length === 1) return keys;
	if (catalog?.ok) {
		const known = new Set(catalog.fields.map((f) => f.name));
		const unknown = keys.filter((k) => !known.has(k));
		if (unknown.length > 0) return unknown;
	}
	return keys;
}

/** 从自省结果里取某字段的可选值（取不到 ⇒ 空数组，绝不臆造）。 */
function choicesOf(catalog: SchemaFieldsResult | null, name: string): string[] {
	if (!catalog?.ok) return [];
	const hit = catalog.fields.find((f) => f.name === name);
	if (!hit?.choices) return [];
	return hit.choices.map((c) => c.value);
}

/**
 * 把服务端的明文拒绝包成结构化信封：**点名字段** + **列可选值** + 稳定 `VALIDATION` 码。
 *
 * 自省是**尽力**的：`/settings/issue` 需管理员，拿不到就只说"没拿到"，
 * 而不是把无权限说成字段不存在（`#73` 的 403≠404 纪律）。
 */
async function explainFieldRejection(
	cli: OneDevClient,
	written: FieldValues,
	err: unknown
): Promise<OneDevError> {
	const raw = messageOf(err);
	const status = err instanceof OneDevError ? err.status : undefined;
	let catalog: SchemaFieldsResult | null = null;
	try {
		catalog = await schemaFields(cli);
	} catch {
		catalog = null;
	}
	const culprits = culpritFields(raw, written, catalog);
	const badValues = invalidValuesIn(raw);
	const named = fieldsNamedIn(raw);

	let message: string;
	if (UNDEFINED_FIELD_RE.test(raw)) {
		message = `工单字段「${culprits.join("、")}」在本实例的工单字段配置里**不存在**（服务端：Undefined field）`;
	} else if (INVALID_FIELDS_RE.test(raw) && EMPTY_VALUE_RE.test(raw)) {
		message = `工单字段「${culprits.join("、")}」不接受空值（allowEmpty=false）：要清空请显式传 []，并且该字段必须允许为空`;
	} else if (badValues.length > 0) {
		message = `工单字段「${culprits.join("、")}」收到不在可选范围内的值：${badValues.join("、")}`;
	} else {
		message = `工单字段写入被服务端拒绝${status !== undefined ? `(HTTP ${status})` : ""}：${culprits.join("、")}`;
	}

	const choiceLines: string[] = [];
	for (const name of named.length > 0 ? named : culprits) {
		const values = choicesOf(catalog, name);
		if (values.length > 0) choiceLines.push(`「${name}」可选值：${values.join("、")}`);
	}
	const hints: string[] = [];
	if (choiceLines.length > 0) hints.push(choiceLines.join("；"));
	else if (catalog?.ok === true)
		// 自省**成功**但没拿到枚举值：如实区分「字段不在实例字段池里」与「该字段不是枚举类型」，
		// 不能把"字段不存在"说成"没管理员权限"（那是把 403 与 404 混为一谈的同一个错）。
		hints.push(
			`实例字段池里没有「${(named.length > 0 ? named : culprits).join("、")}」的可选值（该字段可能不存在，或不是枚举类型）；${SCHEMA_HINT}`
		);
	else hints.push(`未能从实例自省出该字段的可选值（/settings/issue 需管理员权限）；${SCHEMA_HINT}`);
	hints.push(`服务端原文：${raw.slice(0, 240)}`);
	return fieldValidation(message, hints.join(" | "));
}

/**
 * 写字段失败的统一出口：**字段类**拒绝走结构化信封（点名字段 + 列可选值），
 * 其余原因（404 工单不存在 / 401 凭据 / 5xx）原样交给 `translateError`，不抢语义。
 */
export async function fieldWriteFailure(
	cli: OneDevClient,
	fields: FieldValues,
	err: unknown
): Promise<OneDevError> {
	if (isFieldRejection(messageOf(err))) return explainFieldRejection(cli, fields, err);
	const status = err instanceof OneDevError ? err.status : undefined;
	return new OneDevError(translateError(err), status, true);
}
