/**
 * `#N` 的渲染上下文判定（pi-onedev#196 · 评审 P1-1 / P2-1）。
 *
 * 唯一权威：server-core `entityreference/ReferenceUtils.java:28` 的 PATTERN
 *
 *   (?<prefix>^|\W+)
 *   (?<type>(issue|build|workspace|pr|(pull\s+request))\s+)?
 *   (?<reference>(((?<projectPath>\w([\w-/\.]*\w)?)?#)|((?<projectKey>[A-Z][A-Z]+)-))(?<number>\d+))
 *   (?=$|\W+)
 *
 * 三个推论（本文件的全部规则都从它推出；别处不许自带第二套判据）：
 *
 * 1. Java 默认 `\W` 是 **ASCII** 语义（未开 UNICODE_CHARACTER_CLASS）⇒ 只有 ASCII 词字符前缀
 *    （`a#1` / `proj#1` / `other/x#1`）才算"已限定"。
 *    连字符、冒号、括号、引号、`/`、CJK 前缀**全部**是 `\W+` ⇒ 都会被渲染成"当前项目引用"。
 *    把它们当成"不是裸号"跳过 = 在目标项目里静默**错指**（比悬空更毒）。
 * 2. `(?<type>...)` 紧邻在前 ⇒ `build #3` / `pr #5` 是 build/PR 引用，不是 issue 号；
 *    改写它会把 build 号变成"别的项目里的 build 号"。`issue #42` 仍按 issue 号处理。
 * 3. `IGNORED_TAGS = {code, a}` ⇒ 围栏/行内代码里的文本不参与引用渲染；链接目标与裸 URL 是
 *    href（HTML 属性），不是正文。这些位置的 `#N` 改了反而是破坏（URL/颜色值会被写坏）。
 */
export interface TextRange {
	start: number;
	end: number;
}

/** 类型化引用前缀（权威 PATTERN 的 `(?<type>...)` 组）。 */
export type TypedRefKind = "issue" | "build" | "workspace" | "pr" | "pull request";

/** ASCII 词字符 = Java 默认 `\w`；只有它能证明"这个 # 不是裸引用"。 */
export function isWordChar(ch: string): boolean {
	return /^[A-Za-z0-9_]$/.test(ch);
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /(`+)[^\n]*?\1/g;
const LINK_DEST = /\]\([^)\n]*\)/g;
const LINK_DEF = /^ {0,3}\[[^\]\n]+\]:[ \t]*<?[^\s>]+>?/gm;
const BARE_URL = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"')\]]+/g;

/** 围栏代码块区间（未闭合的围栏吃到文末：宁可少改，也不写坏代码块）。 */
function fencedRanges(text: string): TextRange[] {
	const out: TextRange[] = [];
	let open: number | null = null;
	let pos = 0;
	for (;;) {
		const nl = text.indexOf("\n", pos);
		const end = nl === -1 ? text.length : nl;
		if (FENCE_LINE.test(text.slice(pos, end))) {
			if (open === null) open = pos;
			else {
				out.push({ start: open, end });
				open = null;
			}
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	if (open !== null) out.push({ start: open, end: text.length });
	return out;
}

function matchesAsRanges(text: string, re: RegExp): TextRange[] {
	const out: TextRange[] = [];
	for (const m of text.matchAll(re)) {
		const start = m.index ?? 0;
		out.push({ start, end: start + m[0].length });
	}
	return out;
}

/**
 * 不参与引用渲染的区间：围栏代码、行内代码、链接目标、链接定义、裸 URL。
 * 纯函数、逐次重算；重叠区间由 `isIgnored` 取并集。
 */
export function ignoredRanges(text: string): TextRange[] {
	return [
		...fencedRanges(text),
		...matchesAsRanges(text, INLINE_CODE),
		...matchesAsRanges(text, LINK_DEST),
		...matchesAsRanges(text, LINK_DEF),
		...matchesAsRanges(text, BARE_URL),
	];
}

export function isIgnored(index: number, ranges: readonly TextRange[]): boolean {
	return ranges.some((r) => index >= r.start && index < r.end);
}

const TYPE_PREFIX = /(?:^|[^A-Za-z0-9_])(pull\s+request|issue|build|workspace|pr)\s+$/i;

/** `#` 之前的类型关键字（无则 null）；大小写不敏感，同权威 PATTERN。 */
export function typedRefKind(text: string, refIndex: number): TypedRefKind | null {
	const before = text.slice(Math.max(0, refIndex - 24), refIndex);
	const m = TYPE_PREFIX.exec(before);
	if (m === null) return null;
	return (m[1] ?? "").toLowerCase().replace(/\s+/g, " ") as TypedRefKind;
}

/**
 * CSS 风格的 3/6 位全十进制 hex：`#123456` 无条件算（工单号不会是六位十进制），
 * `#123` 只在紧邻 CSS 声明分隔符（`color: #123`）时算 —— 否则任何三位工单号
 * （`#196`）都会被刷成"疑似颜色"，把报告噪声当成信号。
 */
export function isHexColorLike(text: string, refIndex: number, digits: string): boolean {
	if (!/^[0-9]+$/.test(digits)) return false;
	if (digits.length === 6) return true;
	if (digits.length !== 3) return false;
	return /:\s*$/.test(text.slice(Math.max(0, refIndex - 12), refIndex));
}
