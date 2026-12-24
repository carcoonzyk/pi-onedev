/**
 * 迁移引用重写（pi-onedev#196 / 决议 #189 §3）。
 *
 * 三条硬规则，一条不变量：
 *   1. 集合内且有目标号 ⇒ `#N` 改写为 `#newN`；
 *   2. 集合内但目标号未知（dry-run 尚未建单）⇒ 限定为 `{sourceProject}#N`
 *      并计入 `unresolved` —— 宁可少改，也不让裸号在目标项目里**错指**；
 *   3. 集合外 ⇒ 限定为 `{sourceProject}#N`；
 *   4. 类型化引用（`build #3` / `workspace #4` / `pr #5` / `pull request #6`）⇒ **同样限定**为
 *      `build {sourceProject}#3`（评审 P2-1）：权威 PATTERN 允许 type 组与 projectPath 组并存，
 *      而**跳过**会让 `build #3` 落进目标项目后指向目标项目的 build #3 —— 与裸 issue 号同构的
 *      静默错指。类型化引用**永不**按 issue 映射改写（build 号 ≠ issue 号）。
 * 不变量：输出的 target 文本里**不存在**任何被本扫描器认得的裸 `#N`（类型化形态一并计入）。
 *
 * 作用面是工单正文 + 每条评论正文（#189 §3）；字段值不处理。
 *
 * 「什么算裸号」不在这里发明，全部来自 OneDev 渲染权威 —— 见 `ref-context.ts` 顶部
 * （`ReferenceUtils.java:28` 的 PATTERN）。要点：只有 ASCII 词字符前缀才算已限定；
 * 代码/链接目标/URL 不参与渲染；`build #3` 这类类型化引用不是 issue 号。
 */

import {
	type TypedRefKind,
	ignoredRanges,
	isHexColorLike,
	isIgnored,
	isWordChar,
	typedRefKind,
} from "./ref-context.js";

export interface RefMapping {
	from: number;
	to: number | null;
}

export interface IssueRefOccurrence {
	number: number;
	/** `#` 在文本中的字符下标。 */
	index: number;
	/** 匹配结束下标（不含）。 */
	end: number;
	raw: string;
	/** 1-based 行号。 */
	line: number;
	/** 类型化前缀（`build #3` ⇒ "build"）；null = 普通 issue 引用。 */
	typed: TypedRefKind | null;
}

export interface RefRewriteOptions {
	sourceProject: string;
	mappings: readonly RefMapping[];
	/** 明细上限（默认 50）；计数不受限。 */
	detailLimit?: number;
}

type RefChangeKind = "rewritten" | "qualified" | "unresolved";

export interface RefDetail {
	kind: RefChangeKind;
	from: number;
	to: number | null;
	replacement: string;
	line: number;
	/** 该行原文（有界），供人工核对。 */
	context: string;
	/**
	 * 歧义标记（评审 P2-1）：形似 CSS 颜色。改写照做（方向安全：只过度限定、不错指），
	 * 但必须让人看得见，不许静默。
	 */
	ambiguous: "hex-color-like" | null;
	/** 类型化前缀（评审 P2-1）：非 null 时本次只做 `{type} {project}#N` 限定。 */
	typed: TypedRefKind | null;
}

export interface RefReport {
	sourceProject: string;
	mapping: RefMapping[];
	rewritten: number;
	qualified: number;
	unresolved: number;
	occurrences: number;
	/** 其中形似 hex 颜色的条数（明细见 details[].ambiguous）。 */
	ambiguous: number;
	/** 其中类型化非 issue 引用的条数（已限定；明细见 details[].typed）。 */
	typedQualified: number;
	details: RefDetail[];
	detailsTruncated: boolean;
}

interface IssueRefScan {
	occurrences: IssueRefOccurrence[];
}

const DEFAULT_DETAIL_LIMIT = 50;
const CONTEXT_CHARS = 160;

/** `#` 后必须是数字串，且后面不再接词字符（`#12abc` 不是引用）。 */
const REF_RE = /#(\d+)(?![0-9A-Za-z_])/g;

function lineOf(text: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
	return line;
}

function contextOf(text: string, index: number): string {
	const start = text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
	const end = text.indexOf("\n", index);
	const line = text.slice(start, end === -1 ? text.length : end).trim();
	return line.length > CONTEXT_CHARS ? `${line.slice(0, CONTEXT_CHARS)}…` : line;
}

/**
 * 扫描 `#N`：判定唯一入口（rewrite 与 findBare 共用同一份判据）。
 *
 * 三种"不是裸号"的证据，逐条对应渲染权威：
 *   - 前一个字符是 ASCII 词字符 ⇒ 已限定（`a#1` / `other/x#1`）；
 *   - 落在代码/链接目标/URL 区间 ⇒ 渲染器不把它当正文（`IGNORED_TAGS={code,a}` + href 属性）；
 *   - 前面紧跟 `build` / `workspace` / `pr` / `pull request` ⇒ 不是 **issue** 号，但它仍是**裸号**
 *     （评审 P2-1）⇒ 记为 occurrence 并带上 typed 前缀，由改写器做 `{type} {project}#N` 限定。
 */
function scanIssueRefsDetailed(text: string): IssueRefScan {
	const ranges = ignoredRanges(text);
	const occurrences: IssueRefOccurrence[] = [];
	for (const match of text.matchAll(REF_RE)) {
		const index = match.index ?? 0;
		if (index > 0 && isWordChar(text[index - 1] ?? "")) continue;
		if (isIgnored(index, ranges)) continue;
		const raw = match[0];
		const number = Number(match[1]);
		if (!Number.isSafeInteger(number) || number <= 0) continue;
		occurrences.push({
			number,
			index,
			end: index + raw.length,
			raw,
			line: lineOf(text, index),
			typed: typedRefKind(text, index),
		});
	}
	return { occurrences };
}

export function scanIssueRefs(text: string): IssueRefOccurrence[] {
	return scanIssueRefsDetailed(text).occurrences;
}

/**
 * 输出安全不变量：target 文本里不得再有**非目标号**的裸 `#N`。
 *
 * `allowed` 是本次改写产出的目标号（`#newN` 本来就是给目标项目读的裸号）；
 * 除它们之外的任何裸号都意味着"漏改"，必须能被调用方判红。
 */
export function findBareIssueRefs(
	text: string,
	allowed: readonly number[] = []
): IssueRefOccurrence[] {
	const ok = new Set(allowed);
	return scanIssueRefs(text).filter((o) => !ok.has(o.number));
}

function mappingOf(mappings: readonly RefMapping[]): Map<number, number | null> {
	const map = new Map<number, number | null>();
	for (const m of mappings) {
		if (!Number.isSafeInteger(m.from) || m.from <= 0) continue;
		if (!map.has(m.from)) map.set(m.from, m.to);
	}
	return map;
}

function sortedMapping(mappings: readonly RefMapping[]): RefMapping[] {
	const byFrom = new Map<number, RefMapping>();
	for (const m of mappings) if (!byFrom.has(m.from)) byFrom.set(m.from, { from: m.from, to: m.to });
	return [...byFrom.values()].sort((a, b) => a.from - b.from);
}

function emptyReport(opts: RefRewriteOptions): RefReport {
	return {
		sourceProject: opts.sourceProject,
		mapping: sortedMapping(opts.mappings),
		rewritten: 0,
		qualified: 0,
		unresolved: 0,
		occurrences: 0,
		ambiguous: 0,
		typedQualified: 0,
		details: [],
		detailsTruncated: false,
	};
}

/**
 * 重写一段文本。返回改写后的全文 + 全域计数 + 有界明细。
 *
 * `mappings` 的顺序不参与判据（报表里按 `from` 排序），同一 `from` 重复时取第一个。
 */
export function rewriteIssueRefs(
	text: string,
	opts: RefRewriteOptions
): { text: string; report: RefReport } {
	if (opts.sourceProject.trim().length === 0) {
		throw new Error("rewriteIssueRefs 需要非空 sourceProject（限定集合外引用必须知道源项目）");
	}
	const limit = opts.detailLimit ?? DEFAULT_DETAIL_LIMIT;
	if (!Number.isInteger(limit) || limit < 1) {
		throw new Error(`detailLimit 必须是 >=1 的整数（实际 ${JSON.stringify(opts.detailLimit)}）`);
	}
	const { occurrences } = scanIssueRefsDetailed(text);
	const report = emptyReport(opts);
	if (occurrences.length === 0) return { text, report };

	const map = mappingOf(opts.mappings);
	report.occurrences = occurrences.length;
	let out = "";
	let cursor = 0;
	for (const occ of occurrences) {
		let kind: RefChangeKind;
		let replacement: string;
		let to: number | null = null;
		// 类型化非 issue 引用（评审 P2-1）：只限定，绝不按 issue 映射改号 ——
		// build #3 变成 #500 会把"源项目的 build 3"写成"目标项目的 issue 500"。
		const typedNonIssue = occ.typed !== null && occ.typed !== "issue";
		if (typedNonIssue) {
			kind = "qualified";
			replacement = `${opts.sourceProject}#${String(occ.number)}`;
			report.typedQualified += 1;
		} else if (map.has(occ.number)) {
			to = map.get(occ.number) ?? null;
			if (to !== null) {
				kind = "rewritten";
				replacement = `#${String(to)}`;
			} else {
				kind = "unresolved";
				replacement = `${opts.sourceProject}#${String(occ.number)}`;
			}
		} else {
			kind = "qualified";
			replacement = `${opts.sourceProject}#${String(occ.number)}`;
		}
		const ambiguous: "hex-color-like" | null = isHexColorLike(text, occ.index, occ.raw.slice(1))
			? "hex-color-like"
			: null;
		if (ambiguous !== null) report.ambiguous += 1;
		out += text.slice(cursor, occ.index) + replacement;
		cursor = occ.end;
		report[kind] += 1;
		if (report.details.length < limit) {
			report.details.push({
				kind,
				from: occ.number,
				to,
				replacement,
				line: occ.line,
				context: contextOf(text, occ.index),
				ambiguous,
				typed: occ.typed,
			});
		}
	}
	out += text.slice(cursor);
	report.detailsTruncated = report.details.length < occurrences.length;
	// 运行时硬断言：改写后的文本不得残留任何"非本次目标号"的裸号。
	// （这是"禁止裸 `#N` 落到目标项目"的最后一道自检；守卫测试另有独立反证。）
	const allowed = report.mapping.flatMap((m) => (m.to === null ? [] : [m.to]));
	const leftovers = findBareIssueRefs(out, allowed);
	if (leftovers.length > 0) {
		throw new Error(
			`rewriteIssueRefs 自检失败：输出残留裸引用 ${leftovers.map((o) => o.raw).join(", ")}`
		);
	}
	return { text: out, report };
}
