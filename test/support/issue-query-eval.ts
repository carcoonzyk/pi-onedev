/**
 * Hermetic evaluator for the **subset of OneDev's IssueQuery DSL that
 * `onedev_ready` emits** (pi-onedev#96).
 *
 * ---------------------------------------------------------------------------
 * 为什么必须自己写一个解析器，而不是正则扫关键词
 * ---------------------------------------------------------------------------
 * `test/scoping.test.ts` 原来用正则扫 `"Field" is "value"`。那种做法对 #96 的
 * 判据**天然失效**：`not (has any "Sub Issues")` / `any "Parent Issue" matching (…)`
 * 是嵌套结构，正则表达不了"否定作用于哪个子句"，于是**任意改坏 query 仍然命中同一批
 * 行** —— 那就是守卫恒绿的空转。
 *
 * 本模块只做一件事：把 query 字符串当成**语法**解析，语法错就抛 `QueryError(406)`，
 * 与真服务端行为同形（`not has any …`、`"has any" "…"`、`"Number" is "path#N"` 三条
 * 实测都是 406，见 #86/#87 与 `src/ready.ts` 模块头）。因此"把 query 改坏"在下游表
 * 现为**响亮的 406**，绝不会退化成"静默零行"——后者是 frontier 最坏的失败形态。
 *
 * 已知面（其余一律 406，绝不猜）：
 *   字段  : Project / State / Title / Number / Assignees / Tags / Type
 *   算子  : `is` / `is not` / `is empty` / `contains`
 *
 * `Tags` / `Type`（pi-onedev#153）：两者都是多值 ChoiceField，`"<Field>" is "x"` 是**成员
 * 判定**（live 实测 2026-10-26：`"Tags" is "wayfinder:map"` 命中带该标签的票，
 * `"Type" is "map"` 命中 `Type: ["wayfinder","map"]` 的地图票，`not (…)` 给补集）。
 * Map Guard 与 ready 的地图排除都吃这两条谓词，故夹具必须能真求值——否则「把改好的 query
 * 又退回标题启发式」在测试里会表现为静默命中同一批行。老票的 wire 形态是标量（`"Bug"`），
 * 新票是数组（`["Bug"]`），两种形状都必须按成员判定求值。
 *   链接  : `has any "<spec name>"` / `any "<spec name>" matching (<query>)`
 *   逻辑  : `and` / `not (<query>)` / `(<query>)`
 *
 * 链接 spec 名与方向（stock OneDev，`#84` 已记录无 link-spec 枚举端点）：
 *   spec 1 「Sub Issues」   opposite「Parent Issue」  方向性：parent(source) → child(target)
 *   spec 2 「Related」      opposite「Related」       对称
 *   spec 3 「Blocks」       opposite「Blocked By」   方向性：blocker(source) → blocked(target)
 *
 * spec 3 的 opposite 名由 `pi-onedev#97` 在实例侧补齐（Admin UI，Asymmetric），本求值器
 * 与之同形：#97 全域实测的等价式是
 *   `x ∈ any "Blocks"     matching (S)` ⟺ ∃出边 x→y 且 y ⊨ S
 *   `x ∈ any "Blocked By" matching (S)` ⟺ ∃入边 y→x 且 y ⊨ S
 * ⇒ 名字选哪一侧**就是**方向语义（`#72` 的阻塞下推全靠它）。
 *
 * 未知 link 名的失败形态：live 实测（2026-10-26，本实例）是 **HTTP 500
 * `Link spec not found: <name>`**，不是 406。`#72` 评论里记的 406 也照样被实现侧覆盖
 * （两种状态都归为「实例缺该 link spec」），这里按 live 事实建模成 500。
 */

/** 多值 ChoiceField 的 wire 形态：新票是数组，迁移前的老票是标量（也接受缺字段）。 */
export type MultiValue = string | readonly string[] | null | undefined;

/** 归一成非空字符串列表（标量 → 单元素；null / 缺字段 → 空集）。 */
export function multiValueOf(value: MultiValue): string[] {
	if (value === null || value === undefined) return [];
	const list = Array.isArray(value) ? value : [value];
	return list.filter((v): v is string => typeof v === "string" && v.length > 0);
}

export interface EvalIssue {
	id: number;
	number: number;
	title: string;
	state: string;
	projectPath: string;
	assignees?: string[];
	/** 多值 ChoiceField `Tags` 的实际值，对齐 `GET /issues/{id}/fields` 的形态。 */
	tags?: MultiValue;
	/** 多值 ChoiceField `Type` 的实际值（#153 起地图身份的主判据）。 */
	type?: MultiValue;
}

export interface EvalLink {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
}

export interface EvalCtx {
	issues: EvalIssue[];
	links: EvalLink[];
}

/** Mirrors the live server's rejection of a malformed criterion (HTTP 406). */
export class QueryError extends Error {
	readonly status = 406;
	constructor(detail: string) {
		super(`HTTP 406: Malformed query: ${detail}`);
		this.name = "QueryError";
	}
}

// ---------------------------------------------------------------------------
// Link specs
// ---------------------------------------------------------------------------

interface LinkSpecDef {
	id: number;
	name: string;
	opposite: string | null;
	symmetric?: boolean;
}

const LINK_SPECS: LinkSpecDef[] = [
	{ id: 1, name: "Sub Issues", opposite: "Parent Issue" },
	{ id: 2, name: "Related", opposite: "Related", symmetric: true },
	{ id: 3, name: "Blocks", opposite: "Blocked By" },
];

/**
 * 实例未配置该 link spec 名时**真实服务端**的失败形态（live 实测 2026-10-26）：
 * `HTTP 500: Link spec not found: <name>`。夹具必须同形，否则实现侧「406 才处理」
 * 的一行判断会在门禁里假绿、在真实例上静默退回未过滤集合。
 */
export class LinkSpecNotFound extends Error {
	readonly status = 500;
	constructor(name: string) {
		super(`HTTP 500: Link spec not found: ${name}`);
		this.name = "LinkSpecNotFound";
	}
}

function specByName(name: string): LinkSpecDef {
	const hit = LINK_SPECS.find((s) => s.name === name || s.opposite === name);
	if (!hit) throw new LinkSpecNotFound(name);
	return hit;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type Token = { t: "(" } | { t: ")" } | { t: "word"; v: string } | { t: "str"; v: string };

function tokenize(query: string): Token[] {
	const out: Token[] = [];
	let i = 0;
	while (i < query.length) {
		const c = query[i];
		if (c === " " || c === "\t" || c === "\n" || c === "\r") {
			i += 1;
			continue;
		}
		if (c === "(") {
			out.push({ t: "(" });
			i += 1;
			continue;
		}
		if (c === ")") {
			out.push({ t: ")" });
			i += 1;
			continue;
		}
		if (c === '"') {
			let s = "";
			i += 1;
			while (i < query.length && query[i] !== '"') {
				if (query[i] === "\\") {
					s += query[i + 1] ?? "";
					i += 2;
					continue;
				}
				s += query[i];
				i += 1;
			}
			if (i >= query.length) throw new QueryError("unterminated quoted string");
			i += 1;
			out.push({ t: "str", v: s });
			continue;
		}
		const m = /^[A-Za-z_][A-Za-z_0-9]*/.exec(query.slice(i));
		if (!m) throw new QueryError(`unexpected character ${JSON.stringify(c)} at offset ${i}`);
		out.push({ t: "word", v: m[0] });
		i += m[0].length;
	}
	return out;
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

type QueryNode =
	| { k: "and"; l: QueryNode; r: QueryNode }
	| { k: "not"; x: QueryNode }
	| { k: "is"; field: string; value: string; negated: boolean }
	| { k: "empty"; field: string }
	| { k: "contains"; field: string; value: string }
	| { k: "hasAny"; link: string }
	| { k: "anyMatching"; link: string; q: QueryNode };

class Parser {
	private readonly toks: Token[];
	private pos = 0;

	constructor(query: string) {
		this.toks = tokenize(query);
	}

	parse(): QueryNode {
		const node = this.parseExpr();
		if (this.pos < this.toks.length) throw new QueryError("trailing tokens after expression");
		return node;
	}

	private peek(): Token | undefined {
		return this.toks[this.pos];
	}

	private peekWord(w: string): boolean {
		const t = this.peek();
		return t !== undefined && t.t === "word" && t.v === w;
	}

	private expectWord(w: string): void {
		if (!this.peekWord(w))
			throw new QueryError(
				`expected keyword ${JSON.stringify(w)}, got ${this.describe(this.peek())}`
			);
		this.pos += 1;
	}

	private expectStr(what: string): string {
		const t = this.peek();
		if (t === undefined || t.t !== "str")
			throw new QueryError(`expected quoted ${what}, got ${this.describe(t)}`);
		this.pos += 1;
		return t.v;
	}

	private describe(t: Token | undefined): string {
		if (t === undefined) return "end of query";
		if (t.t === "str") return JSON.stringify(t.v);
		if (t.t === "word") return t.v;
		return t.t;
	}

	private parseParen(): QueryNode {
		const t = this.peek();
		if (t === undefined || t.t !== "(")
			throw new QueryError(`expected "(" , got ${this.describe(t)}`);
		this.pos += 1;
		const inner = this.parseExpr();
		const close = this.peek();
		if (close === undefined || close.t !== ")")
			throw new QueryError(`expected ")", got ${this.describe(close)}`);
		this.pos += 1;
		return inner;
	}

	private parseExpr(): QueryNode {
		let left = this.parseTerm();
		while (this.peekWord("and")) {
			this.pos += 1;
			left = { k: "and", l: left, r: this.parseTerm() };
		}
		return left;
	}

	private parseTerm(): QueryNode {
		const t = this.peek();
		if (t === undefined) throw new QueryError("unexpected end of query");

		if (t.t === "word" && t.v === "not") {
			this.pos += 1;
			// Grammar trap 1: `not` without parens is a live 406 — keep it a 406 here.
			const open = this.peek();
			if (open === undefined || open.t !== "(")
				throw new QueryError(
					`"not" must be followed by a parenthesised group, got ${this.describe(open)}`
				);
			return { k: "not", x: this.parseParen() };
		}

		if (t.t === "(") return this.parseParen();

		if (t.t === "word" && t.v === "has") {
			this.pos += 1;
			this.expectWord("any");
			return { k: "hasAny", link: this.expectStr("link spec name after `has any`") };
		}

		if (t.t === "word" && t.v === "any") {
			this.pos += 1;
			const link = this.expectStr("link spec name after `any`");
			this.expectWord("matching");
			return { k: "anyMatching", link, q: this.parseParen() };
		}

		if (t.t === "str") {
			this.pos += 1;
			const field = t.v;
			if (this.peekWord("is")) {
				this.pos += 1;
				const negated = this.peekWord("not");
				if (negated) this.pos += 1;
				if (this.peekWord("empty")) {
					this.pos += 1;
					if (negated) throw new QueryError('"is not empty" is not a supported criterion');
					return { k: "empty", field };
				}
				return { k: "is", field, value: this.expectStr(`value after "is"`), negated };
			}
			if (this.peekWord("contains")) {
				this.pos += 1;
				return { k: "contains", field, value: this.expectStr('value after "contains"') };
			}
			// Grammar trap 2: `"has any" "Sub Issues"` lands here — the operator got
			// quoted, so the following token is another string, not an operator.
			throw new QueryError(
				`${JSON.stringify(field)} is not followed by a supported operator (is / is not / is empty / contains)`
			);
		}

		throw new QueryError(`unexpected token ${this.describe(t)}`);
	}
}

/** Parse a OneDev issue query into an AST; throws {@link QueryError} (406) on malformed input. */
function parseIssueQuery(query: string): QueryNode {
	if (query.trim().length === 0) throw new QueryError("empty query");
	return new Parser(query).parse();
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** ProjectCriteria.java → WildcardUtils.matchPath: full-path match with `*` / `**`. */
function matchPath(pattern: string, path: string): boolean {
	const re = new RegExp(
		`^${pattern
			.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "::GLOBSTAR::")
			.replace(/\*/g, "[^/]*")
			.replace(/::GLOBSTAR::/g, ".*")}$`
	);
	return re.test(path);
}

const SUPPORTED_FIELDS = new Set([
	"Project",
	"State",
	"Title",
	"Number",
	"Assignees",
	"Tags",
	"Type",
]);

function assertField(field: string): void {
	if (!SUPPORTED_FIELDS.has(field))
		throw new QueryError(`unsupported criterion field ${JSON.stringify(field)}`);
}

function assigneesOf(issue: EvalIssue): string[] {
	return (issue.assignees ?? []).filter((a) => typeof a === "string" && a.length > 0);
}

/**
 * 多值字段的成员集（服务端语义：标量也算一个成员）。`Tags` 与 `Type` 共用这条规则——
 * 两者都是 ChoiceField，`is` 在这类字段上求的是**成员资格**，不是整集相等。
 */
function multiOf(issue: EvalIssue, field: "Tags" | "Type"): string[] {
	return multiValueOf(field === "Tags" ? issue.tags : issue.type);
}

/** Does this issue sit at the named side of a link of this spec? */
function hasLinkOnNamedSide(
	issue: EvalIssue,
	spec: LinkSpecDef,
	name: string,
	ctx: EvalCtx
): boolean {
	if (spec.symmetric)
		return ctx.links.some(
			(l) =>
				l.specId === spec.id &&
				l.sourceId !== l.targetId &&
				(l.sourceId === issue.id || l.targetId === issue.id)
		);
	const ownerSide = name === spec.name;
	return ctx.links.some((l) => {
		if (l.specId !== spec.id || l.sourceId === l.targetId) return false;
		return ownerSide ? l.sourceId === issue.id : l.targetId === issue.id;
	});
}

function neighborsFor(
	issue: EvalIssue,
	spec: LinkSpecDef,
	name: string,
	ctx: EvalCtx
): EvalIssue[] {
	const ownerSide = spec.symmetric || name === spec.name;
	const ids: number[] = [];
	for (const l of ctx.links) {
		if (l.specId !== spec.id || l.sourceId === l.targetId) continue;
		if (ownerSide && l.sourceId === issue.id) ids.push(l.targetId);
		if (!ownerSide && l.targetId === issue.id) ids.push(l.sourceId);
	}
	const out: EvalIssue[] = [];
	for (const id of ids) {
		const hit = ctx.issues.find((i) => i.id === id);
		if (hit) out.push(hit);
	}
	return out;
}

function evalQueryNode(node: QueryNode, issue: EvalIssue, ctx: EvalCtx): boolean {
	switch (node.k) {
		case "and":
			return evalQueryNode(node.l, issue, ctx) && evalQueryNode(node.r, issue, ctx);
		case "not":
			return !evalQueryNode(node.x, issue, ctx);
		case "hasAny":
			return hasLinkOnNamedSide(issue, specByName(node.link), node.link, ctx);
		case "anyMatching":
			return neighborsFor(issue, specByName(node.link), node.link, ctx).some((n) =>
				evalQueryNode(node.q, n, ctx)
			);
		case "empty": {
			assertField(node.field);
			if (node.field !== "Assignees")
				throw new QueryError(`"${node.field}" is empty is not supported`);
			return assigneesOf(issue).length === 0;
		}
		case "contains": {
			assertField(node.field);
			if (node.field !== "Title") throw new QueryError(`"${node.field}" contains is not supported`);
			return issue.title.includes(node.value);
		}
		case "is": {
			assertField(node.field);
			let hit: boolean;
			switch (node.field) {
				case "Project":
					hit = matchPath(node.value, issue.projectPath);
					break;
				case "State":
					hit = issue.state === node.value;
					break;
				case "Title":
					hit = issue.title === node.value;
					break;
				case "Number":
					// Grammar trap 3: `"Number" is "path#N"` is a live 406 (Invalid number).
					if (!/^\d+$/.test(node.value))
						throw new QueryError(`Invalid number ${JSON.stringify(node.value)}`);
					hit = issue.number === Number(node.value);
					break;
				case "Tags":
				case "Type":
					// 多值字段的 `is` = 成员判定（不是整集相等）。
					hit = multiOf(issue, node.field).includes(node.value);
					break;
				default:
					hit = assigneesOf(issue).includes(node.value);
			}
			return node.negated ? !hit : hit;
		}
	}
}

/** Apply a query to the fixture world. Throws {@link QueryError} (406) exactly like the server. */
export function evaluateIssueQuery(query: string, ctx: EvalCtx): EvalIssue[] {
	const ast = parseIssueQuery(query);
	return ctx.issues.filter((i) => evalQueryNode(ast, i, ctx));
}
