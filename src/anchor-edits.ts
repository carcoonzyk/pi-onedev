/**
 * **锚点外科编辑的共享判据**（唯一实现；pi-onedev#193 / 决议 #188 comment 12280）。
 *
 * 纯函数、零 I/O：全部失败都发生在**任何请求之前**。issue 正文（`descriptionEdits`）与
 * 评论（`edits`）共用这一份判据 —— **不写第二份**：两套判据必然漂移。
 *
 * 四条契约：
 * 1. **一个 base、倒序 splice**：所有 edits 对**同一份不可变原文**求位置（非增量），
 *    再从后往前拼 ⇒ 命中区间重叠可被检出并拒绝，而不是静默拼错。
 * 2. **唯一性 = 重叠计数**：`aaa` 里找 `aa` 算 2 次 ⇒ 拒绝（pi 的 split 非重叠计数会算 1 次
 *    并改第一处；账本的不对称决定要更严：误拒只需补上下文重试，误写是把 append-only
 *    记录改在错的位置）。
 * 3. **exact-first，唯一放宽项是每行行尾空白**：不做 NFKC、不换引号、不换破折号、不换空格。
 *    锚点来自 `onedev_comment list` 的 JSON 原文，漂移面是复制粘贴的行尾空白，不是
 *    「重打一遍」的排版漂移（pi 的四组映射为后者设计，附带改写风险却落在账本上）。
 * 4. **字节保真**：替换只发生在原文坐标上；被触碰行里未被锚点覆盖的字节逐字不变。
 *
 * 0 命中 ⇒ Dice 候选行（1-based）；≥2 命中 ⇒ 全部命中位置 + 行号。行为参考（未复制源码）：
 * pi coding-agent `core/tools/edit-diff.ts` + `edit.ts` commit `c11a73bfb` 的失败模式清单。
 */

import {
	type AnchorCandidate,
	anchorCandidates,
	formatCandidates,
	previewText as preview,
} from "./anchor-candidates.js";
import { OneDevError } from "./client.js";

// 候选行打分住在 ./anchor-candidates.ts（单一职责）；判据面沿用既有导出名，不破调用方 import。
export { type AnchorCandidate, anchorCandidates } from "./anchor-candidates.js";

/** 一条锚点编辑：`oldText` 必须在原始正文里恰好出现一次，替换为 `newText`。 */
export interface AnchorEdit {
	oldText: string;
	newText: string;
}

/** 命中方式（可见性：调用方要知道这次**不是**逐字命中）。 */
type AnchorMatchedBy = "exact" | "trailing-whitespace";

/** 单条 edit 的 diff 摘要（成功路径返回值）。 */
export interface AnchorEditDelta {
	/** 在 edits 数组里的 0-based 下标。 */
	index: number;
	/** 锚点预览（单行化 + 截断）。 */
	anchor: string;
	/** 命中次数（成功时恒为 1）。 */
	matches: number;
	/** 命中区间的 1-based 起始行 / 结束行。 */
	startLine: number;
	endLine: number;
	/** **原文里被替换的字节数**（行尾宽容命中时含被吞掉的空白）。 */
	oldLength: number;
	newLength: number;
	/** `newLength - oldLength`（正=变长）。 */
	deltaLength: number;
	matchedBy: AnchorMatchedBy;
}

/** splice 结果：整篇新正文 + 逐条 diff 摘要。 */
export interface AnchorEditPlan {
	content: string;
	deltas: AnchorEditDelta[];
}

/**
 * 现场标签：错误文案必须点名**真实现场**（`issue#175` / `comment#9263`）与**真实参数名**
 * （`descriptionEdits` / `edits`）—— 两件事都不能靠调用方猜。
 */
export interface AnchorEditSite {
	label: string;
	param: string;
	/** 整篇改写用的参数名（comment 面是 `content`，issue 面是 `description`）。 */
	rewrite: string;
	/** 只读查面提示（必须点名真实现场的工具与 action，如 `onedev_comment action=get`）。 */
	inspectHint: string;
}

/** 1-based 行号（`offset` 处字符所在行）。 */
function lineOfOffset(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === "\n") line += 1;
	return line;
}

/**
 * `needle` 在 `haystack` 里的**全部**出现位置（含相互重叠）。刻意逐字符步进（`idx + 1`）：
 * 唯一性判据是「恰好一次」，重叠出现同样是歧义锚点，非重叠计数会静默算成 1 次并写坏正文。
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

/** 正则元字符转义（锚点是字面文本，不是模式）。 */
function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 行尾空白宽容模式：把锚点**每一行**的行尾空白折叠成 `[ \t\r]*`。只放宽这一项 ——
 * `<CR>` 也算行尾空白，于是 CRLF 正文配 LF 锚点能命中；全角标点/弯引号/破折号一个都不动。
 */
function trailingWhitespacePattern(needle: string): RegExp {
	const lines = needle.split("\n").map((line) => escapeRegExp(line.replace(/[ \t\r]+$/, "")));
	return new RegExp(`${lines.join("[ \\t\\r]*\\n")}[ \\t\\r]*`, "g");
}

/** 宽容模式下的**重叠**扫描（`lastIndex = index + 1`，与 {@link matchOffsets} 同一口径）。 */
function tolerantRanges(original: string, needle: string): { start: number; end: number }[] {
	const pattern = trailingWhitespacePattern(needle);
	const out: { start: number; end: number }[] = [];
	let hit = pattern.exec(original);
	while (hit !== null) {
		out.push({ start: hit.index, end: hit.index + hit[0].length });
		pattern.lastIndex = hit.index + 1;
		hit = pattern.exec(original);
	}
	return out;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** 现场后缀：文案点名 `issue#175` / `comment#9263`，而不是让调用方猜是哪本账。 */
function siteSuffix(site: AnchorEditSite): string {
	return `（现场 ${site.label}）`;
}

/**
 * 参数宽容 + 形状校验的**唯一入口**（工具面经验：Opus / GLM 会把 JSON **字符串**当结构化
 * 参数传，也会传单个对象）。解析失败同样是 VALIDATION —— 不静默当成"没给"。
 */
export function normalizeAnchorEdits(value: unknown, site: AnchorEditSite): AnchorEdit[] {
	const at = siteSuffix(site);
	let candidate = value;
	if (typeof value === "string") {
		try {
			candidate = JSON.parse(value);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw validation(
				`${site.param} 是 JSON 字符串形态但解析失败（${msg}）：没有可应用的锚点${at}`,
				`要么传数组 [{"oldText":"…","newText":"…"}]，要么传单个 {oldText,newText} 对象`
			);
		}
	}
	let list: AnchorEdit[];
	if (Array.isArray(candidate)) list = candidate as AnchorEdit[];
	else if (candidate !== null && typeof candidate === "object") list = [candidate as AnchorEdit];
	else
		throw validation(
			`${site.param} 必须是数组或单个 {oldText,newText} 对象（实际 ${typeof candidate}）${at}`,
			`形如 [{"oldText":"原文片段","newText":"替换文本"}]`
		);
	assertAnchorEditsShape(list, site);
	return list;
}

/**
 * 形状校验（**不需要原文**，故可在任何 REST 调用之前跑）：fail-fast，零 HTTP。
 * `oldText === newText` 是"以为改了"的经典形态（写入必然成功但没有变化），静默放过等于自欺。
 */
export function assertAnchorEditsShape(
	edits: unknown,
	site: AnchorEditSite
): asserts edits is AnchorEdit[] {
	const at = siteSuffix(site);
	if (!Array.isArray(edits))
		throw validation(
			`${site.param} 必须是数组（实际 ${typeof edits}）${at}`,
			`形如 [{"oldText":"原文片段","newText":"替换文本"}]；整篇改写请用 ${site.rewrite}`
		);
	if (edits.length === 0)
		throw validation(
			`${site.param} 为空数组：没有任何锚点可编辑，是「静默无操作」形态（未发出任何写请求）${at}`,
			`要么给出至少一条 {oldText,newText}，要么改用 ${site.rewrite} 整篇写入`
		);
	edits.forEach((raw, i) => {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw))
			throw validation(
				`${site.param}[${i}] 不是对象（实际 ${raw === null ? "null" : typeof raw}）${at}`,
				"每一项必须是 {oldText: string, newText: string}"
			);
		const e = raw as Record<string, unknown>;
		if (typeof e.oldText !== "string" || e.oldText.length === 0)
			throw validation(
				`${site.param}[${i}].oldText 缺失或为空字符串：空锚点会命中任意位置（0 宽匹配），语义无定义${at}`,
				"oldText 必须是原文里的一段非空文本（建议带上足够的上下文以保唯一）"
			);
		if (typeof e.newText !== "string")
			throw validation(
				`${site.param}[${i}].newText 必须是字符串（实际 ${typeof e.newText}）${at}`,
				'删除片段用 newText: ""，不要省略字段'
			);
		if (e.oldText === e.newText)
			throw validation(
				`${site.param}[${i}] 的 oldText 与 newText 完全相同：该 edit 写入必然「成功」但正文零变化${at}`,
				`${site.inspectHint}；编辑请给出真正不同的 newText`
			);
	});
}

/**
 * 全或无 splice：所有 edits 对**同一份原始正文**定位 → 唯一性断言 → 重叠断言 → 从后往前拼。
 * 任何一条断言失败都抛 VALIDATION（调用方尚未发出写请求 ⇒ 正文逐字未变）。
 */
export function planAnchorEdits(
	original: string,
	edits: unknown,
	site: AnchorEditSite
): AnchorEditPlan {
	assertAnchorEditsShape(edits, site);
	const at = siteSuffix(site);
	const lines = original.split("\n");
	type Range = {
		index: number;
		start: number;
		end: number;
		matchedBy: AnchorMatchedBy;
		edit: AnchorEdit;
	};
	const ranges: Range[] = [];

	edits.forEach((edit, index) => {
		const exact = matchOffsets(original, edit.oldText);
		const hits =
			exact.length === 0
				? tolerantRanges(original, edit.oldText)
				: exact.map((start) => ({ start, end: start + edit.oldText.length }));
		if (hits.length !== 1) {
			// 0 命中 ⇒ 相似度候选；≥2 命中 ⇒ 命中现场本身（含该行原文），后者比相似度更准。
			const named: AnchorCandidate[] =
				hits.length === 0
					? anchorCandidates(original, edit.oldText)
					: hits.map((h) => {
							const line = lineOfOffset(original, h.start);
							return { line, text: preview(lines[line - 1] ?? "") };
						});
			const why = hits.length === 0 ? "未匹配任何正文片段" : "锚点不唯一（正文里有多处相同片段）";
			throw validation(
				`${site.param}[${index}].oldText 命中 ${hits.length} 次（要求恰好 1 次）：${why}。锚点 «${preview(edit.oldText)}»。${
					hits.length === 0 ? "最近锚点候选" : "命中位置"
				}：${formatCandidates(named)}。全或无：正文逐字未变（未发出任何写请求）${at}`,
				`锚点请带上足够上下文（整行 / 相邻行）以保唯一；要整篇改写请用 ${site.rewrite}`
			);
		}
		const hit = hits[0] as { start: number; end: number };
		ranges.push({
			index,
			start: hit.start,
			end: hit.end,
			matchedBy: exact.length === 0 ? "trailing-whitespace" : "exact",
			edit,
		});
	});

	const ordered = [...ranges].sort((a, b) => a.start - b.start);
	for (let i = 1; i < ordered.length; i += 1) {
		const prev = ordered[i - 1] as Range;
		const cur = ordered[i] as Range;
		if (cur.start < prev.end)
			throw validation(
				`${site.param}[${prev.index}] 与 ${site.param}[${cur.index}] 的命中区间重叠（[${prev.start},${prev.end}) 与 [${cur.start},${cur.end})）：所有 edits 都对同一份原始正文匹配，重叠 splice 语义歧义，拒绝（全或无：正文逐字未变）${at}`,
				"把重叠的两条合并成一条 edit，或让两条锚点不相交"
			);
	}

	let out = original;
	for (const r of [...ordered].reverse()) {
		out = out.slice(0, r.start) + r.edit.newText + out.slice(r.end);
	}
	if (out === original)
		throw validation(
			`${site.param} 全部应用后正文与原文字节完全相同：这是一次「以为改了」的写入（服务端会 200 但 revisionCount 不动）${at}`,
			`确认锚点与替换文本确实改变了正文；${site.inspectHint}`
		);

	const deltas: AnchorEditDelta[] = ranges.map((r) => ({
		index: r.index,
		anchor: preview(r.edit.oldText),
		matches: 1,
		startLine: lineOfOffset(original, r.start),
		endLine: lineOfOffset(original, Math.max(r.start, r.end - 1)),
		oldLength: r.end - r.start,
		newLength: r.edit.newText.length,
		deltaLength: r.edit.newText.length - (r.end - r.start),
		matchedBy: r.matchedBy,
	}));
	return { content: out, deltas };
}
