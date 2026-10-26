/**
 * 状态流转的 **promptFields 缺字段** 识别与提示（pi-onedev#69）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这个模块
 * ---------------------------------------------------------------------------
 * OneDev 的工作流可以为状态流转配置 `promptFields`（`ManualSpec.promptFields`）：
 * 目标态要求填 `Resolution` 之类的字段。缺字段时服务端**直接拒绝事务**，而旧实现
 * 的 `POST /issues/{id}/state-transitions` 只发 `{state, comment}`，`fields` 恒为 `{}`
 * ⇒ agent 关单时被服务端硬拦，且拿不到"缺的是哪个字段"的结构化信息，只能盲试。
 *
 * ## 判据为什么是"语义词 + 引号字段名"而不是写死一句文案
 * 服务端的拒绝文案由工作流/校验引擎生成，本仓**没有**它的稳定格式证据（本轮不臆造
 * 一个 live 响应）。因此这里只承诺**可验证的能力**：
 *   - 只在文案命中"必填/required/prompt fields"语义时介入（不乱翻译普通 400）；
 *   - 从中提取**引号包裹**的候选项当字段名（OneDev 的校验文案习惯把字段名加引号）；
 *   - 提取不到字段名时**不编造**：明确说"服务端未给出字段名"，并指路 `fields` 参数。
 *
 * 这套判据是 fail-open 的：识别不出就原样上抛，绝不把别的错误改写成 promptFields 提示。
 *
 * ## 与 `fields` 的其他两条写通道的区别（pi-onedev#151）
 * `fields` 参数名在三个 action 上复用，但语义不同：`update` 是 `POST /issues/{id}/fields`
 * 的**整替字段写入**，`create` 是随 `POST /issues` 建单同批写入，而这里（close/reopen）是
 * 工作流的 **promptFields** —— 只对本次流转生效、要求什么字段由实例工作流决定。
 * 三段路标的唯一渲染来源在 `./known-fields.ts`（`promptFieldsDescription`），
 * 本模块只管「缺字段怎么识别、怎么提示」，两者不共用同一段文案。
 */

/** 命中即认为"这是必填字段/流转提示字段"类拒绝。 */
const REQUIRED_MARKERS: readonly RegExp[] = [
	/is required/i,
	/required field/i,
	/is mandatory/i,
	/must not be (?:empty|null)/i,
	/cannot be (?:empty|null)/i,
	/prompt\s*fields?/i,
	/必填/,
	/缺失/,
	/未填写/,
];

/** 引号包裹的候选（"…" / “…” / '…'）。 */
const QUOTED = /["“'’]([^"”'’]{1,80})["”'’]/g;

/** 候选是否像一个**字段名**（而不是一句说明文字）。 */
function looksLikeFieldName(value: string): boolean {
	const t = value.trim();
	if (t.length === 0 || t.length > 60) return false;
	// 字段名是短标识符：不含句读/换行，词数受限（Resolution、Target Version、解决版本…）
	if (/[:：,，;；。！？\n\r]/.test(t)) return false;
	return t.split(/\s+/).length <= 4;
}

/** 文案像不像"promptFields 缺字段"类拒绝（不含字段名提取）。 */
export function isPromptFieldRejection(message: string): boolean {
	return REQUIRED_MARKERS.some((re) => re.test(message));
}

/**
 * 从服务端拒绝文案里提取缺失字段名。
 * 命中不了必填语义词 ⇒ 返回空数组（**不猜**）；命中但没有引号字段名 ⇒ 也返回空数组。
 */
export function extractPromptFields(message: string): string[] {
	if (!isPromptFieldRejection(message)) return [];
	const out: string[] = [];
	for (const m of message.matchAll(QUOTED)) {
		const name = m[1]?.trim();
		if (name && looksLikeFieldName(name) && !out.includes(name)) out.push(name);
	}
	return out;
}

/**
 * 人类可读提示：有字段名就点名（可直接照着写 `fields`），没有就明说"服务端未给出字段名"。
 */
export function promptFieldsHintText(missing: readonly string[]): string {
	if (missing.length === 0)
		return "提示：该状态流转要求填写 promptFields（工作流强约束字段），但服务端文案未给出字段名；请按实例工作流配置在 fields 里补齐后重试";
	return `提示：该状态流转要求填写 promptFields（工作流强约束字段），缺：${missing.join("、")}。请在 onedev_issue 的 fields 参数中补齐（如 {${missing
		.map((f) => `"${f}": "<值>"`)
		.join(", ")}}）后重试`;
}
