/**
 * 最小 semver range 判定引擎（pi-onedev#43）。
 *
 * 职责单一：只回答「某版本是否落在某 range 内」。**不认识的一律返回 `null`（判不定）**，
 * 由调用方 fail-closed 判红——这是全仓防「恒真判据充当门禁」红线的关键路径。
 *
 * 支持：空格并列的 `>=x.y.z` / `>` / `<=` / `<` / `=x.y.z` 与 caret `^x.y.z`。
 * 不支持（返回 `null`）：`~`、`*`、`x`、`||`、连字符区间、空串。
 *
 * 为什么不引 semver 依赖：门禁自己用的判定器若来自被门禁管控的依赖树，
 * 一次上游漂移就能改写本仓的门禁语义；而且 devDependencies 里多一个包
 * 就要多一条 knip/dispatch 负担。约 100 行、够用即止，是刻意选择。
 */

interface SemVer {
	major: number;
	minor: number;
	patch: number;
	pre: string[];
}

/** 解析 `major.minor.patch[-pre][+build]`；不合法返回 `null`（交调用方 fail-closed）。 */
function parseVersion(raw: string): SemVer | null {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] === undefined ? [] : m[4].split("."),
	};
}

/** semver 标准序：无 prerelease 高于有 prerelease；逐标识符数字优先于字母。 */
function cmp(a: SemVer, b: SemVer): number {
	if (a.major !== b.major) return a.major < b.major ? -1 : 1;
	if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
	if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
	if (a.pre.length === 0 && b.pre.length === 0) return 0;
	if (a.pre.length === 0) return 1;
	if (b.pre.length === 0) return -1;
	for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
		const x = a.pre[i];
		const y = b.pre[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const nx = /^\d+$/.test(x);
		const ny = /^\d+$/.test(y);
		if (nx && ny) {
			if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
		} else if (nx !== ny) {
			return nx ? -1 : 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

export interface Comparator {
	op: ">=" | ">" | "<=" | "<" | "=";
	version: SemVer;
}

const OPS = new Set([">=", "<=", ">", "<", "="]);

/** 解析 range 为比较器集合；语法不认识返回 `null`（交调用方 fail-closed）。 */
export function parseRange(range: string): Comparator[] | null {
	const tokens = range.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;
	const out: Comparator[] = [];
	for (const token of tokens) {
		const m = /^(>=|<=|>|<|=|\^)?(.+)$/.exec(token);
		if (!m) return null;
		const rawOp = m[1] ?? "=";
		const version = parseVersion(m[2]);
		if (!version) return null;
		if (rawOp === "^") {
			// caret：>=x.y.z 且 <(major+1).0.0
			out.push({ op: ">=", version });
			out.push({
				op: "<",
				version: { major: version.major + 1, minor: 0, patch: 0, pre: [] },
			});
			continue;
		}
		if (!OPS.has(rawOp)) return null;
		out.push({ op: rawOp as Comparator["op"], version });
	}
	return out;
}

/**
 * 判定 version 是否落在 range 内。**range 语法不认识时返回 `null`（判不定）**，
 * 调用方必须把 `null` 当作不通过——本仓防恒真的关键路径。
 */
export function satisfies(version: string, range: string): boolean | null {
	const v = parseVersion(version);
	if (!v) return null;
	const comparators = parseRange(range);
	if (!comparators) return null;
	return comparators.every((c) => {
		const r = cmp(v, c.version);
		switch (c.op) {
			case ">=":
				return r >= 0;
			case ">":
				return r > 0;
			case "<=":
				return r <= 0;
			case "<":
				return r < 0;
			case "=":
				return r === 0;
		}
	});
}
