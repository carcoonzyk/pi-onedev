/**
 * 正文**锚点外科编辑**（`descriptionEdits`，pi-onedev#42）——把 `edit` 工具的语义搬进 issue 正文。
 *
 * ---------------------------------------------------------------------------
 * 契约（逐条对齐工单 #42，任何一条都不许"宽松解释"）
 * ---------------------------------------------------------------------------
 * 1. 每个 `oldText` 必须**恰好命中一次**：0 次 或 ≥2 次 ⇒ 响亮失败（VALIDATION），
 *    报出**命中次数 + 最近的锚点候选**，且**零写入**（全或无）。
 * 2. 所有 edits 都对**同一份原始正文**匹配（**非增量应用**）⇒ 命中区间重叠可被检出并拒绝。
 *    这条是 1 的必然推论：增量应用时第二个 edit 看到的是被第一个改过的文本，"同一份原文"
 *    的语义就悄悄丢了。
 * 3. 原子：**一次 GET → 全或无 splice → 一次 POST**（见 {@link planDescriptionEdits} 与
 *    `updateIssue` 的接线）。绝不 per-edit 各发一次 GET/POST。
 * 4. 与 `description`（整篇覆盖/追加）**互斥**（校验在 `update.ts` 的
 *    `assertDescriptionSourcesExclusive`，且在**任何 REST 调用之前**）。
 * 5. 正文写入路径必须是 `application/json`——工单记载 `text/plain` 会返回 `200`
 *    但**完全不生效**（`revCount` 纹丝不动、无任何报错）。该陷阱的机器判据在
 *    `test/guards/description-edits.guard.test.ts`（写入路径 content-type 断言）。
 *
 * ---------------------------------------------------------------------------
 * 为什么错误信息要带"锚点候选"
 * ---------------------------------------------------------------------------
 * `oldText` 打偏时（0 命中）调用方唯一需要的信息是"正文里最像的几行在哪"。只回一句
 * "未命中"等于让调用方重新读整篇正文——那正是本能力要消灭的成本。故 0 命中时按
 * **字符三元组 Dice 相似度**给 top-3 行候选；≥2 命中时直接列出全部命中位置（行号 +
 * 该行原文）。两者都带 1-based 行号，可直接跳到现场。
 */

import { OneDevError } from "../client.js";

/** 一条锚点编辑：`oldText` 必须在原始正文里恰好出现一次，替换为 `newText`。 */
export interface DescriptionEdit {
	oldText: string;
	newText: string;
}

/** 单条 edit 的 diff 摘要（成功路径的返回值，工单要求"锚点 / 长度变化"）。 */
export interface EditDelta {
	/** 在 `descriptionEdits` 数组里的 0-based 下标。 */
	index: number;
	/** 锚点预览（单行化 + 截断，便于日志里直接认人）。 */
	anchor: string;
	/** 该 `oldText` 在**原始正文**里的命中次数（成功时恒为 1）。 */
	matches: number;
	/** 锚点命中的 1-based 起始行 / 结束行。 */
	startLine: number;
	endLine: number;
	oldLength: number;
	newLength: number;
	/** `newLength - oldLength`（正=变长）。 */
	deltaLength: number;
}

/** splice 结果：整篇新正文 + 逐条 diff 摘要。 */
export interface DescriptionEditPlan {
	description: string;
	deltas: EditDelta[];
}

/** 锚点候选（行号 1-based；`score` 仅在相似度回退路径上有意义）。 */
export interface AnchorCandidate {
	line: number;
	text: string;
	score?: number;
}

const PREVIEW_MAX = 80;

function preview(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX)}…` : flat;
}

/** 1-based 行号（`offset` 处字符所在行）。 */
function lineOfOffset(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === "\n") line += 1;
	return line;
}

/**
 * 统计 `needle` 在 `haystack` 里的**全部**出现位置（含相互重叠的出现）。
 *
 * 刻意逐字符步进（`idx + 1`）而不是"命中后跳 needle.length"：#42 的判据是
 * 「恰好命中一次」，重叠出现（如 `aaa` 在 `aaaa` 里）同样是**歧义锚点**，
 * 非重叠计数会把它静默算成 1 次并写坏正文。
 */
export function matchOffsets(haystack: string, needle: string): number[] {
	const out: number[] = [];
	if (needle.length === 0) return out;
	let idx = haystack.indexOf(needle);
	while (idx !== -1) {
		out.push(idx);
		idx = haystack.indexOf(needle, idx + 1);
	}
	return out;
}

/** 字符三元组集合（Dice 系数用；短于 3 的串退化为整串单元素）。 */
function trigrams(text: string): Set<string> {
	const flat = text.replace(/\s+/g, " ").toLowerCase();
	if (flat.length === 0) return new Set();
	if (flat.length < 3) return new Set([flat]);
	const out = new Set<string>();
	for (let i = 0; i + 3 <= flat.length; i += 1) out.add(flat.slice(i, i + 3));
	return out;
}

function dice(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	for (const t of a) if (b.has(t)) inter += 1;
	return (2 * inter) / (a.size + b.size);
}

/**
 * 0 命中时的"最近锚点候选"：按字符三元组 Dice 相似度给正文各行打分，取 top-`limit`。
 *
 * 打分基准是 `oldText` 的**每一行**（取每行对正文行的最大相似度再对正文行聚合），
 * 因为锚点常常是多行片段，拿整段去比单行会整体偏低、候选排序反而失真。
 */
export function anchorCandidates(haystack: string, needle: string, limit = 3): AnchorCandidate[] {
	const needles = needle
		.split("\n")
		.map((l) => trigrams(l))
		.filter((s) => s.size > 0);
	if (needles.length === 0 || haystack.length === 0) return [];
	const scored: AnchorCandidate[] = [];
	haystack.split("\n").forEach((line, i) => {
		const grams = trigrams(line);
		if (grams.size === 0) return;
		let best = 0;
		for (const n of needles) best = Math.max(best, dice(grams, n));
		scored.push({
			line: i + 1,
			text: preview(line),
			score: Math.round(best * 1000) / 1000,
		});
	});
	scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.line - b.line);
	return scored.slice(0, limit);
}

function formatCandidates(candidates: AnchorCandidate[]): string {
	if (candidates.length === 0) return "（正文为空，无候选）";
	return candidates
		.map((c) => `第 ${c.line} 行 «${c.text}»${c.score === undefined ? "" : ` (相似度 ${c.score})`}`)
		.join("；");
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/**
 * 形状校验（**不需要原文**，故可在任何 REST 调用之前跑）：fail-fast，零 HTTP。
 * 空数组 / 非字符串 / 空锚点 / `oldText === newText` 全部拒绝——后者是"以为改了"的
 * 经典形态（写入必然成功但没有变化），静默放过等于让调用方自欺。
 */
export function assertDescriptionEditsShape(edits: unknown): asserts edits is DescriptionEdit[] {
	if (!Array.isArray(edits))
		throw validation(
			`descriptionEdits 必须是数组（实际 ${typeof edits}）`,
			'形如 [{"oldText":"原文片段","newText":"替换文本"}]；整篇改写请用 description'
		);
	if (edits.length === 0)
		throw validation(
			"descriptionEdits 为空数组：没有任何锚点可编辑，是「静默无操作」形态（未发出任何写请求）",
			"要么给出至少一条 {oldText,newText}，要么改用 description 整篇写入"
		);
	edits.forEach((raw, i) => {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw))
			throw validation(
				`descriptionEdits[${i}] 不是对象（实际 ${raw === null ? "null" : typeof raw}）`,
				"每一项必须是 {oldText: string, newText: string}"
			);
		const e = raw as Record<string, unknown>;
		if (typeof e.oldText !== "string" || e.oldText.length === 0)
			throw validation(
				`descriptionEdits[${i}].oldText 缺失或为空字符串：空锚点会命中任意位置（0 宽匹配），语义无定义`,
				"oldText 必须是原文里的一段非空文本（建议带上足够的上下文以保唯一）"
			);
		if (typeof e.newText !== "string")
			throw validation(
				`descriptionEdits[${i}].newText 必须是字符串（实际 ${typeof e.newText}）`,
				'删除片段用 newText: ""，不要省略字段'
			);
		if (e.oldText === e.newText)
			throw validation(
				`descriptionEdits[${i}] 的 oldText 与 newText 完全相同：该 edit 写入必然「成功」但正文零变化`,
				"若只是想确认片段存在，请用 action=get；编辑请给出真正不同的 newText"
			);
	});
}

/**
 * 全或无 splice：所有 edits 对**同一份原始正文**定位 → 唯一性断言 → 重叠断言 → 从后往前拼。
 *
 * 任何一条断言失败都抛 VALIDATION（调用方尚未发出 POST ⇒ 正文逐字未变）。
 */
export function planDescriptionEdits(original: string, edits: unknown): DescriptionEditPlan {
	assertDescriptionEditsShape(edits);
	const ranges: { index: number; start: number; end: number; edit: DescriptionEdit }[] = [];

	edits.forEach((edit, index) => {
		const hits = matchOffsets(original, edit.oldText);
		if (hits.length !== 1) {
			// 0 命中 ⇒ 相似度候选；≥2 命中 ⇒ 命中现场本身（含该行原文），后者比相似度更准。
			const lines = original.split("\n");
			const named: AnchorCandidate[] =
				hits.length === 0
					? anchorCandidates(original, edit.oldText)
					: hits.map((h) => {
							const line = lineOfOffset(original, h);
							return { line, text: preview(lines[line - 1] ?? "") };
						});
			const why = hits.length === 0 ? "未匹配任何正文片段" : "锚点不唯一（正文里有多处相同片段）";
			throw validation(
				`descriptionEdits[${index}].oldText 命中 ${hits.length} 次（要求恰好 1 次）：${why}。锚点 «${preview(edit.oldText)}»。${
					hits.length === 0 ? "最近锚点候选" : "命中位置"
				}：${formatCandidates(named)}。全或无：正文逐字未变（未发出任何写请求）`,
				"锚点请带上足够上下文（整行 / 相邻行）以保唯一；要整篇改写请用 description"
			);
		}
		const start = hits[0] as number;
		ranges.push({ index, start, end: start + edit.oldText.length, edit });
	});

	const ordered = [...ranges].sort((a, b) => a.start - b.start);
	for (let i = 1; i < ordered.length; i += 1) {
		const prev = ordered[i - 1] as (typeof ordered)[number];
		const cur = ordered[i] as (typeof ordered)[number];
		if (cur.start < prev.end)
			throw validation(
				`descriptionEdits[${prev.index}] 与 descriptionEdits[${cur.index}] 的命中区间重叠（[${prev.start},${prev.end}) 与 [${cur.start},${cur.end})）：所有 edits 都对同一份原始正文匹配，重叠 splice 语义歧义，拒绝（全或无：正文逐字未变）`,
				"把重叠的两条合并成一条 edit，或让两条锚点不相交"
			);
	}

	let out = original;
	const deltas: EditDelta[] = [];
	for (const r of [...ordered].reverse()) {
		out = out.slice(0, r.start) + r.edit.newText + out.slice(r.end);
	}
	// deltas 按调用方给出的下标顺序返回（而不是 splice 顺序），便于逐条对账。
	for (const r of ranges) {
		const startLine = lineOfOffset(original, r.start);
		deltas.push({
			index: r.index,
			anchor: preview(r.edit.oldText),
			matches: 1,
			startLine,
			endLine: lineOfOffset(original, Math.max(r.start, r.end - 1)),
			oldLength: r.edit.oldText.length,
			newLength: r.edit.newText.length,
			deltaLength: r.edit.newText.length - r.edit.oldText.length,
		});
	}
	return { description: out, deltas };
}
