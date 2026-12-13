/**
 * 守卫：**文档不得教已迁走的 action**（pi-onedev#213）。
 *
 * ---------------------------------------------------------------------------
 * 这是 `docs-tool-names.guard.test.ts` 盖不到的那个洞
 * ---------------------------------------------------------------------------
 * 那条守卫只判「`onedev_*` 名字 ⊆ `EXPECTED_ONEDEV_TOOLS`」。工具名在这一票里**一个都没改**
 * （仍是 4 枚），所以"文档还在教 `onedev_act({action:"claim"})`"对它是**完全不可见**的——
 * 而 `#54` 的病历已经写清：文档教一套不存在的 API，下一轮会话就会伪造调用或绕道 REST。
 * 迁移不改名字 ⇒ 必须另有一条判据盯**action 的教法**。
 *
 * ---------------------------------------------------------------------------
 * 判据（三条"教法签名"，全仓内可判、无网络）
 * ---------------------------------------------------------------------------
 * 单靠"同一行出现 `onedev_act` 与 `claim`"会误伤解释性文字（如"从 `onedev_act` 回并"），
 * 于是判据钉在**教法的结构**上：
 *
 *   A **调用行**：同一行里 `onedev_act(` 紧跟 `action: "<迁移动作>"`（含 jsonc/markdown 引号变体）；
 *   B **工具面表格行**：以 `|` 开头的表格行点名 `onedev_act` 且同行出现迁移动作词
 *     （README/SPEC/issue-tracker 的 action 列表就是这个形状）；
 *   C **代码块**：围栏代码块内出现 `onedev_act` 且块内出现 `action: "<迁移动作>"`。
 *
 * 扫描域 = `SCANNED_DOCS`（数据，不是目录猜测）；扩域在这里加一行。
 *
 * ---------------------------------------------------------------------------
 * 声明式挂账（债务必须有哨兵，不许静默扩大到"整类文件都不扫"）
 * ---------------------------------------------------------------------------
 * 两处仍写着旧教法，但它们**本票不能改**：
 *   - `src/protocol.ts`：`#217` 的逐字定稿，**字节账 1078 ±0** 由 `protocol-face.guard.test.ts` 钉死；
 *   - `skills/pi-onedev/references/protocols.md`：规矩面**全文唯一源**，与上者同文，
 *     必须与 `protocol.ts` **同一票**一起改（两处措辞不一致比留着旧文本更糟）。
 * 故它们进 `DECLARED_DEBT`，并各带一条**哨兵**：文件里必须**仍然**存在旧教法 ——
 * 哪天有人把它改干净了，哨兵立刻红并提示"把这一条从 DECLARED_DEBT 移入 SCANNED_DOCS"。
 *
 * 变异靶点（评审可复现）：
 *   - 往任一扫描域文档里插一行 `onedev_act({action:"claim"})` ⇒ A 判红并点名文件与行号；
 *   - 把某工具面表格行的 action 列加回 `claim` ⇒ B 判红；
 *   - 在代码块里写 `await tools.onedev_act({ action: "link" })` ⇒ C 判红（块起始行点名）。
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** 迁移走的三个 action（pi-onedev#213）。判据只认这三个词。 */
const MIGRATED_ACTIONS = ["claim", "link", "search"] as const;

/**
 * 扫描域：**注册面文档**（与 `docs-tool-names` 的域同源 + SKILL 与配方）。
 * 加一行 = 扩域；删一行 = 缩小盲区声明，必须在本文件里说清理由。
 */
const SCANNED_DOCS = [
	"README.md",
	"SPEC.md",
	"docs/agents/issue-tracker.md",
	"docs/agents/onedev.md",
	"skills/pi-onedev/SKILL.md",
	"skills/pi-onedev/references/codemode-recipes.md",
] as const;

/**
 * 声明式挂账（见文件头）：这两份**仍含旧教法**且本票不得改。
 * 每条都带哨兵 —— 债务还清那天必须搬进 `SCANNED_DOCS`。
 */
const DECLARED_DEBT = [
	{
		rel: "src/protocol.ts",
		reason: "pi-onedev#217 逐字定稿（字节账 1078 ±0 由 protocol-face.guard.test.ts 钉死）",
	},
	{
		rel: "skills/pi-onedev/references/protocols.md",
		reason: "规矩面全文唯一源，与 src/protocol.ts 同文，须同一票一起改（pi-onedev#217 的后续）",
	},
] as const;

interface Violation {
	/** 教法签名 A / B / C。 */
	kind: "A" | "B" | "C";
	/** 1-based 行号（C 报围栏起始行）。 */
	line: number;
	/** 命中的原文（trim 后）。 */
	text: string;
}

/** 转义正则元字符（`escapeRe` 而非 `escape`：后者是全局属性名，遮蔽会被 lint 判红）。 */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 迁移动作词（词边界；`search` 不会被 `researcher` 误命中）。 */
const ACTION_WORD = new RegExp(`\\b(${MIGRATED_ACTIONS.join("|")})\\b`, "i");
/** 引号三态（双 / 单 / 反引号）：用码点写，避免源码里与模板字符串互踩。 */
const QUOTE = "[\\x22\\x27\\x60]";
/** `action: "claim"` 形态（三种引号态都算，中间允许空白）。 */
const ACTION_ASSIGN = new RegExp(`action\\s*:\\s*${QUOTE}?(${MIGRATED_ACTIONS.join("|")})\\b`, "i");
/** 行级教法 A：`onedev_act(` 之后（同一行）出现 `action: "<迁移动作>"`。 */
const CALL_LINE = new RegExp(
	`onedev_act\\s*\\([^\\n]*action\\s*:\\s*${QUOTE}?(${MIGRATED_ACTIONS.join("|")})\\b`,
	"i"
);
/**
 * 判据本体（纯函数，供真实文档与合成夹具共用同一份实现 —— 负控不另写一条）。
 *
 * 逐行扫描 + 围栏块扫描：没有行区间 / 前 N 行 / `break` 位置哨兵。
 */
function teachingViolations(text: string): Violation[] {
	const out: Violation[] = [];
	const lines = text.split("\n");
	let fenceStart: number | null = null;
	let fenceLines: string[] = [];

	const flushFence = (): void => {
		if (fenceStart === null) return;
		const body = fenceLines.join("\n");
		if (/\bonedev_act\b/.test(body) && ACTION_ASSIGN.test(body)) {
			out.push({
				kind: "C",
				line: fenceStart,
				text: `代码块含 onedev_act + ${ACTION_ASSIGN.source}`,
			});
		}
		fenceStart = null;
		fenceLines = [];
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const lineNo = i + 1;
		if (/^\s*```/.test(line)) {
			if (fenceStart === null) {
				fenceStart = lineNo;
				fenceLines = [];
			} else {
				flushFence();
			}
			continue;
		}
		if (fenceStart !== null) {
			fenceLines.push(line);
			continue;
		}
		if (CALL_LINE.test(line)) out.push({ kind: "A", line: lineNo, text: line.trim() });
		else if (/^\s*\|/.test(line) && /\bonedev_act\b/.test(line) && ACTION_WORD.test(line))
			out.push({ kind: "B", line: lineNo, text: line.trim() });
	}
	flushFence();
	return out;
}

function read(rel: string): string {
	return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

describe("guard: 文档不得教 onedev_act 承载 claim/link/search（pi-onedev#213）", () => {
	it("扫描域与挂账表都不空、且不相交（防空集恒真 + 防债务偷偷扩面）", () => {
		expect(SCANNED_DOCS.length).toBeGreaterThan(0);
		expect(DECLARED_DEBT.length).toBeGreaterThan(0);
		const scanned = new Set<string>(SCANNED_DOCS);
		for (const debt of DECLARED_DEBT) expect(scanned.has(debt.rel)).toBe(false);
	});

	it("扫描域每一份都真的存在且整篇被扫（不是「文件不在就当干净」）", () => {
		for (const rel of SCANNED_DOCS) {
			const text = read(rel);
			expect(text.length, `${rel} 是空文件`).toBeGreaterThan(200);
		}
	});

	it("扫描域零残留：README / SPEC / 两篇 docs / SKILL / 配方 都不再教旧家", () => {
		const problems: string[] = [];
		for (const rel of SCANNED_DOCS) {
			for (const v of teachingViolations(read(rel)))
				problems.push(`${rel}:${v.line} [${v.kind}] ${v.text}`);
		}
		expect(problems).toEqual([]);
	});

	it("挂账哨兵：两处声明式债务必须**仍然**是旧教法（改干净了就要从挂账搬走）", () => {
		for (const debt of DECLARED_DEBT) {
			expect(
				teachingViolations(read(debt.rel)).length,
				`${debt.rel} 已不再教旧教法 ⇒ 把这一条从 DECLARED_DEBT 移入 SCANNED_DOCS（${debt.reason}）`
			).toBeGreaterThan(0);
		}
	});
});

// ---------------------------------------------------------------------------
// 负控：判据对三种教法签名都必须有鉴别力（合成夹具，不动真实文档）
// ---------------------------------------------------------------------------

describe("负控 · 三种教法签名各自可判", () => {
	it("签名 A：调用行 `onedev_act({action: <迁移动作>})` ⇒ 红在那一行", () => {
		const v = teachingViolations(`前言\n- 认领：\`onedev_act({action:"claim", ref:"a#1"})\`\n后记`);
		expect(v.map((x) => [x.kind, x.line])).toEqual([["A", 2]]);
	});

	it("签名 A 的引号变体（jsonc / 无引号 / 单引号）同样可判", () => {
		for (const sample of [
			`await onedev_act({ action: "link", source: "a#1" })`,
			`onedev_act({ action: 'search', query: '"State" is "Open"' })`,
			"onedev_act({action:claim})",
		]) {
			expect(teachingViolations(sample).length, sample).toBeGreaterThan(0);
		}
	});

	it("签名 B：工具面表格行点名 onedev_act 且动作列含迁移动作 ⇒ 红", () => {
		const v = teachingViolations(
			"| 工具 | action |\n| --- | --- |\n| `onedev_act` | `claim` `link` `pulls` |"
		);
		expect(v.map((x) => [x.kind, x.line])).toEqual([["B", 3]]);
	});

	it("签名 C：代码块内 onedev_act + action 迁移动作 ⇒ 红在围栏起始行", () => {
		const v = teachingViolations(
			`标题\n\n\`\`\`javascript\nawait tools.onedev_act({\n  action: "claim"\n});\n\`\`\`\n`
		);
		expect(v.map((x) => [x.kind, x.line])).toEqual([["C", 3]]);
	});

	it("解释性文字（不构成教法）不判红 —— 否则守卫会逼人删掉迁移说明", () => {
		const clean = [
			'- 认领防竞争：`onedev_issue({action:"claim"})` 三步走（`pi-onedev#213` 从 `onedev_act` 回并）',
			"| `onedev_act` | 平台运维聚合 | `pulls` `builds` `iterations` |",
			'```javascript\ntools.onedev_issue({ action: "link", linkAction: "add" });\n```',
		].join("\n");
		expect(teachingViolations(clean)).toEqual([]);
	});

	it("`search` 词边界：`researcher` / `linkSpec` 之类的非 action 词不误报", () => {
		const clean = "| `onedev_act` | 运维聚合：researcher 视图 / linkSpec 自省 |";
		expect(teachingViolations(clean)).toEqual([]);
	});

	it("迁移动作的**新家**教法必须无限制（判据只盯旧家，不误伤新家）", () => {
		const clean = [
			`onedev_issue({action:"claim", ref:"a#1"})`,
			"| `onedev_issue` | `claim` `link` `search` |",
			'```javascript\nawait tools.onedev_issue({ action: "search", query: "x" });\n```',
		].join("\n");
		expect(teachingViolations(clean)).toEqual([]);
	});
});

/** 防空集恒真：正则本身必须能编译且非空匹配（否则三条签名全是恒真式）。 */
describe("判据自检（防空正则）", () => {
	it("三组正则在迁移动作上确实命中，在无关词上确实不命中", () => {
		expect(CALL_LINE.test('onedev_act({action:"claim"})')).toBe(true);
		expect(CALL_LINE.test('onedev_act({ action: "pulls" })')).toBe(false);
		expect(ACTION_ASSIGN.test('action: "search"')).toBe(true);
		expect(ACTION_ASSIGN.test(`action: "schema"`)).toBe(false);
		for (const w of MIGRATED_ACTIONS) expect(ACTION_WORD.test(w)).toBe(true);
		expect(ACTION_WORD.test("researcher")).toBe(false);
		// 逃逸未用 ⇒ 断言 escapeRe() 至少对元字符有效（防"看起来在转义其实没有"）。
		expect(new RegExp(escapeRe("a.b")).test("axb")).toBe(false);
		expect(new RegExp(escapeRe("a.b")).test("a.b")).toBe(true);
	});
});
