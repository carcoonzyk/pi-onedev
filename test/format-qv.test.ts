/**
 * Issue #17 — qv() must escape BACKSLASHES as well as double quotes.
 *
 * OneDev IssueQuery grammar (server-core/src/main/java/io/onedev/server/
 * search/entity/issue/IssueQuery.g4), lexer rule `Quoted`:
 *
 *     Quoted : '"' ('\\'.|~[\\"])+? '"' ;
 *
 * `\` is the escape character: an escaped char is consumed verbatim and a
 * raw value backslash would eat the following char (e.g. a closing quote)
 * or leave the whole query unparseable (MalformedQuery 500 from
 * IssueQuery.parse in QueryUtils). So qv must emit `\\` for every value
 * backslash BEFORE escaping quotes.
 * Runs against built dist/ (`npm run build` first).
 */
import { describe, expect, it } from "vitest";

const { qv } = await import(new URL("../dist/format.js", import.meta.url).pathname);

// Server-side acceptance check at mock level: this regex is the direct
// translation of the IssueQuery.g4 `Quoted` lexer rule above.
const QUOTED_RULE = /^"((?:\\.|[^\\"])*)"$/;

/** Unescape exactly like the ANTLR lexer consumes `'\\'.` pairs. */
function unescapeLikeServer(quoted: string): string {
	const inner = quoted.slice(1, -1);
	return inner.replace(/\\(.)/g, (_m, c) => c);
}

describe("qv() escaping (Issue #17)", () => {
	it("escapes backslashes before quotes", () => {
		expect(qv("back\\slash")).toBe('"back\\\\slash"');
	});

	it("escapes double quotes", () => {
		expect(qv('say "hi"')).toBe('"say \\"hi\\""');
	});

	it("escapes mixed backslash+quote values", () => {
		expect(qv('a\\b"c')).toBe('"a\\\\b\\"c"');
		expect(qv("\\")).toBe('"\\\\"');
	});

	it("plain values pass through unchanged", () => {
		expect(qv("pi-onedev-smoke")).toBe('"pi-onedev-smoke"');
		expect(qv("a/b/c")).toBe('"a/b/c"');
	});

	it("every escaped value re-parses under the IssueQuery.g4 Quoted rule back to the original", () => {
		const values = [
			"pi-onedev",
			'with "quotes"',
			"with \\ backslash",
			'mixed \\ and " both',
			"C:\\Users\\tmp",
			'trailing quote "',
			"trailing backslash \\",
			'\\\\ " \\\\',
			'中文"值\\路径',
		];
		for (const v of values) {
			const quoted = qv(v);
			const m = QUOTED_RULE.exec(quoted);
			expect(m, `qv(${JSON.stringify(v)}) must satisfy the Quoted rule`).not.toBeNull();
			expect(unescapeLikeServer(quoted)).toBe(v);
		}
	});
});
