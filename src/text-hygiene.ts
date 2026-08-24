/**
 * text-hygiene: foolproof write-path sanitizer for onedev_issues / onedev_comments.
 *
 * Principle: never block a write for fixable problems — repair silently and
 * tell the user exactly what changed; only WARN (never fail) on unfixable
 * suspects. analyzeAndFix returns { fixed, notices } where notices is empty
 * and fixed === input when the text is clean.
 *
 * 1. Auto-fix (counted): LITERAL escape sequences `\n` `\r\n` `\r` `\t`
 *    occurring OUTSIDE fenced/inline code spans become real characters.
 *    Double-escaped `\\n` is left untouched (conservative, no cleverness).
 * 2. Detect-not-fix mojibake markers: U+FFFD replacement chars and classic
 *    double-encoded UTF-8 fragments (e.g. "Ã©", "â€", "ä¸­", "æ–‡").
 *    Emits plain-language Chinese notices; text preserved as-is.
 */

/** Result of analyzeAndFix: sanitized text + human-readable Chinese notices. */
export interface HygieneResult {
	/** Sanitized text. Equals the input when nothing needed fixing. */
	fixed: string;
	/** Plain-language notices; empty array when clean. */
	notices: string[];
}

interface Segment {
	text: string;
	code: boolean;
}

/**
 * Split text into code / non-code segments:
 * - fenced code blocks (``` or ~~~ lines) are code
 * - inline spans between matching backtick runs are code
 */
function splitSegments(text: string): Segment[] {
	const segments: Segment[] = [];
	const push = (text: string, code: boolean) => {
		if (text.length > 0) segments.push({ text, code });
	};

	const fence = /^( {0,3})(```|~~~)/;
	let inFence: string | null = null;
	let buf = "";

	for (const line of text.split(/(?<=\n)/)) {
		if (inFence !== null) {
			buf += line;
			// closing fence: same marker at line start (allow trailing whitespace)
			if (new RegExp(`^${inFence}\\s*(\\n|$)`).test(line)) {
				// flush the whole fenced block as one CODE segment so its bytes
				// never merge into the following non-code segment
				push(buf, true);
				buf = "";
				inFence = null;
			}
			continue;
		}
		if (fence.test(line)) {
			push(buf, false);
			buf = "";
			inFence = line.match(fence)?.[2] ?? "```";
			buf += line;
			continue;
		}
		// non-fence line: carve out inline `code` spans
		let rest = line;
		for (;;) {
			const m = /(^|[^`])((`+)[^`]*\3(?!`))/.exec(rest);
			if (!m) break;
			const before = m[1];
			const span = m[2];
			const idx = m.index + before.length;
			buf += rest.slice(0, idx);
			push(buf, false);
			buf = "";
			push(span, true);
			rest = rest.slice(idx + span.length);
		}
		buf += rest;
	}
	push(buf, inFence !== null);
	return segments;
}

/**
 * Replace literal escapes with real characters outside code spans.
 * A run of 2+ backslashes before n/r/t means double-escaped (`\\n`) — left
 * as-is on purpose. Returns [fixedText, fixCount].
 */
function fixEscapes(text: string): [string, number] {
	let out = "";
	let fixes = 0;
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch !== "\\") {
			out += ch;
			i++;
			continue;
		}
		let run = 0;
		while (text[i + run] === "\\") run++;
		const next = text[i + run];
		if (run === 1 && next !== undefined && "nrt".includes(next)) {
			out += next === "n" ? "\n" : next === "r" ? "\r" : "\t";
			fixes++;
			i += 2;
			continue;
		}
		// double-escaped or trailing backslash: keep verbatim
		out += text.slice(i, i + run);
		i += run;
	}
	return [out, fixes];
}

/** Classic double-encoded UTF-8 fragments (UTF-8 bytes shown as Latin-1/CP1252). */
const MOJIBAKE_FRAGMENTS = [
	"Ã©",
	"Ã¨",
	"Ã¤",
	"Ã¶",
	"Ã¼",
	"Ã±",
	"Ã§",
	"â€",
	"Â ",
	"ä¸­",
	"æ–‡",
	"ä½ ",
	"å¥½",
	"è¿™",
	"çš„",
	"ï¼Œ",
	"ã€‚",
];

function countOccurrences(haystack: string, needle: string): number {
	if (needle.length === 0) return 0;
	return haystack.split(needle).length - 1;
}

/**
 * Sanitize user-supplied write text (title/description/comment).
 * Fixes literal escapes outside code spans; warns on suspected mojibake.
 */
export function analyzeAndFix(text: string): HygieneResult {
	const replacementChars = countOccurrences(text, "\uFFFD");
	let mojibakeHits = 0;
	for (const frag of MOJIBAKE_FRAGMENTS) mojibakeHits += countOccurrences(text, frag);

	const notices: string[] = [];
	if (replacementChars > 0)
		notices.push(`检测到 ${replacementChars} 处替换字符（U+FFFD），已保留原样，请检查原文`);
	if (mojibakeHits > 0)
		notices.push(`检测到 ${mojibakeHits} 处疑似乱码（双重编码），已保留原样，请检查原文`);

	const segments = splitSegments(text);
	let fixed = "";
	let fixes = 0;
	for (const seg of segments) {
		if (seg.code) {
			fixed += seg.text;
			continue;
		}
		const [part, n] = fixEscapes(seg.text);
		fixed += part;
		fixes += n;
	}

	if (fixes > 0)
		notices.unshift(
			`已自动修复 ${fixes} 处字面转义（\\n/\\r\\n/\\r/\\t → 真实换行/制表符），代码段内保持原样`
		);

	if (fixes === 0 && notices.length === 0) return { fixed: text, notices };
	return { fixed, notices };
}

/** Merge several notice lists into an optional hygiene field ([] → undefined). */
export function combineHygiene(...lists: (string[] | undefined | null)[]): string[] | undefined {
	const all = lists.flat().filter((s): s is string => typeof s === "string" && s.length > 0);
	return all.length > 0 ? all : undefined;
}
