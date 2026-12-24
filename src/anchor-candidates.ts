/**
 * **锚点候选行打分**（pi-onedev#193 从 `anchor-edits.ts` 抽出）。
 *
 * 为什么单独成模块：0 命中的诊断价值全在这里 —— 调用方唯一需要的信息是「正文里最像的
 * 几行在哪」。它与「命中/唯一性/重叠/splice」是两件事，抽出来让共享判据留在 300 行内，
 * 也让单一职责可单独验（`test/anchor-edits.test.ts` 的候选行轴）。
 *
 * 打分口径：字符三元组 Dice 系数，基准是 `oldText` 的**每一行**（每行对正文行的最大相似度
 * 再聚合）——拿整段比单行会整体偏低，候选排序反而失真。行号 1-based，可直接跳到现场。
 */

/** 锚点预览长度上限（单行化后截断，便于日志里直接认人）。 */
const PREVIEW_MAX = 80;

/** 单行化 + 截断的预览文本。 */
export function previewText(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX)}…` : flat;
}

/** 锚点候选（行号 1-based；`score` 仅有相似度意义）。 */
export interface AnchorCandidate {
	line: number;
	text: string;
	score?: number;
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

/** 0 命中时的"最近锚点候选"：按字符三元组 Dice 给正文各行打分，取 top-`limit`。 */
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
		scored.push({ line: i + 1, text: previewText(line), score: Math.round(best * 1000) / 1000 });
	});
	scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.line - b.line);
	return scored.slice(0, limit);
}

/** 候选行的可照抄渲染（`第 7 行 «原文»`；带相似度时附加）。 */
export function formatCandidates(candidates: AnchorCandidate[]): string {
	if (candidates.length === 0) return "（正文为空，无候选）";
	return candidates
		.map((c) => `第 ${c.line} 行 «${c.text}»${c.score === undefined ? "" : ` (相似度 ${c.score})`}`)
		.join("；");
}
