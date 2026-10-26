/**
 * 守卫：`onedev_issue` 读面 `method` 化 + 层级速判 + **真递归**（pi-onedev#90）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫
 * ---------------------------------------------------------------------------
 * 旧实现对外写「递归提取该工单的全部子工单树」，代码却只做单跳（`links.filter` 之后
 * 直接取一层）。**契约谎报**的判据不在文案，而在「depth=all 到底展开了几层」——只断言
 * `subIssues.length > 0` 的守卫对此完全失明（单跳也能让 length > 0 恒绿）。
 * 因此本守卫的每一条断言都落在**深度与层级 ref 集合**上，并为每个轴配一条
 * **能编译的破坏性变异**（把真树削成单跳 / 删掉 truncated），证明断言确实点名爆红。
 *
 * 全部断言**穿过工具注册面**：真 import `dist/index.js`、真调默认导出、真拿
 * `registerTool` 定义、真 `execute`、经真 `OneDevClient` 打真 HTTP（本地假服务，
 * query 交给与生产同一份 grammar 求值器 → 改坏 query 会 406 而不是静默零行）。
 *
 * 验收轴（#90）：
 *   1. 有爹票 has_parent=true 且 get_parent 回父 ref；根票 has_parent 必须**严格 false**
 *   2. depth="all" 三层全展开（断言每层 ref 集合）；负控：削成单跳必须在 depth 那行爆红
 *   3. 超 MAX_SUB_ISSUE_NODES ⇒ truncated:true（配 101+ 节点夹具）；负控：删字段必红
 *   4. tree:true ≡ method:"get_sub_issues"（逐 id 相等，禁止两套实现）
 */
import { describe, expect, it } from "vitest";

import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";
import type { EvalLink } from "../support/issue-query-eval.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadIssueTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

/** 在假服务上跑一段工具调用；env 原样恢复（不留宿主污染）。 */
async function withServer<T>(
	world: { issues: FakeIssue[]; links?: EvalLink[] },
	fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer(world);
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = srv.base;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	try {
		return await fn(loadIssueTool(), srv);
	} finally {
		await srv.stop();
		if (saved.server === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = saved.server;
		if (saved.token === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = saved.token;
	}
}

async function call(tool: ToolDef, params: Record<string, unknown>): Promise<unknown> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as unknown;
}

// ---------------------------------------------------------------------------
// 夹具：三层树 + 一个根票
//   10(map) ─┬─ 11 ─┬─ 14 ── 16
//            │      └─ 15
//            ├─ 12
//            └─ 13 (Closed)
//   20 = 独立根票（无爹无娃）
// ---------------------------------------------------------------------------

const issue = (id: number, number: number, title: string, state = "Open"): FakeIssue => ({
	id,
	number,
	title,
	state,
	projectPath: PROJECT,
});

function treeWorld(): { issues: FakeIssue[]; links: EvalLink[] } {
	const issues = [
		issue(1001, 10, "map"),
		issue(1002, 11, "l1-a"),
		issue(1003, 12, "l1-b"),
		issue(1004, 13, "l1-c", "Closed"),
		issue(1005, 14, "l2-a"),
		issue(1006, 15, "l2-b"),
		issue(1007, 16, "l3-a"),
		issue(1008, 20, "standalone"),
	];
	issues[1].comments = [
		{ id: 9001, content: "first", date: "2026-01-01T00:00:00Z" },
		{ id: 9002, content: "second", date: "2026-01-02T00:00:00Z" },
	];
	const link = (id: number, parent: number, child: number): EvalLink => ({
		id,
		sourceId: parent,
		targetId: child,
		specId: 1,
	});
	const links = [
		link(1, 1001, 1002),
		link(2, 1001, 1003),
		link(3, 1001, 1004),
		link(4, 1002, 1005),
		link(5, 1002, 1006),
		link(6, 1005, 1007),
	];
	return { issues, links };
}

interface Node {
	ref: string;
	number: number;
	children?: Node[];
}

interface TreePayload {
	ref: string;
	total: number;
	depth: number | "all";
	maxDepthReached: number;
	truncated: boolean;
	maxNodes: number;
	subIssues: Node[];
}

/** 按层展开成 ref 集合列表（层号 = index+1）。 */
function levelsOf(nodes: Node[]): string[][] {
	const out: string[][] = [];
	let cur: Node[] = nodes;
	while (cur.length > 0) {
		out.push(cur.map((n) => n.ref).sort());
		cur = cur.flatMap((n) => n.children ?? []);
	}
	return out;
}

/**
 * 层数断言：差异必须**点名 depth**（#90 轴 2 的负控要求「红在 depth 那行」）。
 * 单跳实现的形态就是 levels 变短，因此它能被这条断言精确点名。
 */
function expectLevels(nodes: Node[], expected: string[][]): void {
	const actual = levelsOf(nodes);
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`depth: 实际展开 ${actual.length} 层 ≠ 期望 ${expected.length} 层（actual=${JSON.stringify(actual)}）`
		);
}

/** 破坏性变异（能编译）：把真树削成单跳 —— 旧实现在这里的等价形态。 */
function shallowClone(nodes: Node[]): Node[] {
	return nodes.map((n) => ({ ref: n.ref, number: n.number }));
}

const THREE_LEVELS = [
	[`${PROJECT}#11`, `${PROJECT}#12`, `${PROJECT}#13`],
	[`${PROJECT}#14`, `${PROJECT}#15`],
	[`${PROJECT}#16`],
];

// ---------------------------------------------------------------------------
// 轴 1：父子速判 + get_parent
// ---------------------------------------------------------------------------

describe("guard: 层级速判 has_parent / has_children（pi-onedev#90 轴1）", () => {
	it("轴1 · 有爹票 has_parent === true（严格布尔），get_parent 回父 ref", async () => {
		await withServer(treeWorld(), async (tool) => {
			const got = (await call(tool, { action: "get", ref: `${PROJECT}#11` })) as Record<
				string,
				unknown
			>;
			expect(got.has_parent).toBe(true);
			expect(typeof got.has_parent).toBe("boolean");
			expect(got.has_children).toBe(true);
			expect(got.sub_issues_summary).toEqual({ total: 2, completed: 0 });

			const parent = (await call(tool, {
				action: "get",
				method: "get_parent",
				ref: `${PROJECT}#11`,
			})) as Record<string, unknown>;
			expect(parent.has_parent).toBe(true);
			expect(parent.parent).toMatchObject({ ref: `${PROJECT}#10`, number: 10, state: "Open" });
		});
	});

	it("轴1·负控 · 根票 has_parent 必须**严格 false**（不是 undefined / null / 缺字段）", async () => {
		await withServer(treeWorld(), async (tool) => {
			const got = (await call(tool, { action: "get", ref: `${PROJECT}#20` })) as Record<
				string,
				unknown
			>;
			expect(Object.hasOwn(got, "has_parent"), "has_parent 必须存在").toBe(true);
			expect(got.has_parent).toBe(false);
			expect(got.has_children).toBe(false);
			expect(got.sub_issues_summary).toEqual({ total: 0, completed: 0 });

			const parent = (await call(tool, {
				action: "get",
				method: "get_parent",
				ref: `${PROJECT}#20`,
			})) as Record<string, unknown>;
			expect(parent.has_parent).toBe(false);
			expect(parent.parent).toBeNull();
		});
	});

	it("轴1 · sub_issues_summary.completed 以配置终态为准（13 是 Closed ⇒ 1/3）", async () => {
		await withServer(treeWorld(), async (tool) => {
			const got = (await call(tool, { action: "get", ref: `${PROJECT}#10` })) as Record<
				string,
				unknown
			>;
			expect(got.has_children).toBe(true);
			expect(got.sub_issues_summary).toEqual({ total: 3, completed: 1 });
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 2：真递归（depth）
// ---------------------------------------------------------------------------

describe("guard: depth 真递归（pi-onedev#90 轴2）", () => {
	it('轴2 · depth="all" 精确展开 3 层（断言每层 ref 集合）', async () => {
		await withServer(treeWorld(), async (tool) => {
			const tree = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: "all",
			})) as TreePayload;
			expect(tree.maxDepthReached).toBe(3);
			expect(tree.returned).toBe(6);
			expect(tree.truncated).toBe(false);
			expectLevels(tree.subIssues, THREE_LEVELS);
		});
	});

	it("轴2 · 缺省 depth=1 只展开一层（真递归不能被默认开启）", async () => {
		await withServer(treeWorld(), async (tool) => {
			const tree = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
			})) as TreePayload;
			expect(tree.depth).toBe(1);
			expect(tree.maxDepthReached).toBe(1);
			expect(tree.returned).toBe(3);
			expectLevels(tree.subIssues, [THREE_LEVELS[0]]);
		});
	});

	it("轴2·负控 · 把真树削成单跳（旧实现形态）⇒ 层断言必须在 depth 那行点名爆红", async () => {
		await withServer(treeWorld(), async (tool) => {
			const tree = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: "all",
			})) as TreePayload;
			// 变异 M90-1：丢掉全部 children（= 旧单跳实现的可观察结果）
			const shallow = shallowClone(tree.subIssues);
			expect(() => expectLevels(shallow, THREE_LEVELS)).toThrow(/depth: 实际展开 1 层/);
			// 同一断言对真树必须通过 —— 证明它不是"永远抛错"的假守卫
			expect(() => expectLevels(tree.subIssues, THREE_LEVELS)).not.toThrow();
		});
	});

	it("轴2 · 非法 depth ⇒ VALIDATION 且**零 HTTP**（前置校验，不发请求再报错）", async () => {
		await withServer(treeWorld(), async (tool, srv) => {
			srv.reset();
			const payload = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: 0,
			})) as Record<string, unknown>;
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("depth");
			expect(srv.requests).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 3：MAX_NODES 熔断（禁止静默截断）
// ---------------------------------------------------------------------------

/** 101+ 节点的夹具：根 + 3 个 L1 + 每个 L1 下 40 个 L2 = 123 个节点。 */
function oversizedWorld(): { issues: FakeIssue[]; links: EvalLink[] } {
	const issues: FakeIssue[] = [issue(2001, 30, "big-map")];
	const links: EvalLink[] = [];
	let linkId = 1;
	for (let i = 0; i < 3; i += 1) {
		const childId = 2002 + i;
		const childNumber = 31 + i;
		issues.push(issue(childId, childNumber, `l1-${i}`));
		links.push({ id: linkId++, sourceId: 2001, targetId: childId, specId: 1 });
		for (let j = 0; j < 40; j += 1) {
			const grandId = 2100 + i * 40 + j;
			issues.push(issue(grandId, 1000 + i * 40 + j, `l2-${i}-${j}`));
			links.push({ id: linkId++, sourceId: childId, targetId: grandId, specId: 1 });
		}
	}
	return { issues, links };
}

describe("guard: MAX_NODES 熔断必须显式 truncated（pi-onedev#90 轴3）", () => {
	it("轴3 · 123 个节点 ⇒ total 精确停在 100 且 truncated:true", async () => {
		await withServer(oversizedWorld(), async (tool) => {
			const tree = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#30`,
				depth: "all",
			})) as TreePayload;
			expect(tree.maxNodes).toBe(100);
			expect(tree.returned).toBe(100);
			expect(tree.truncated).toBe(true);
			// 熔断发生在第 3 个 L1 分支内 ⇒ 实际触达 2 层
			expect(tree.maxDepthReached).toBe(2);
			// 熔断不静默：payload 必须自带这个字段
			expect(Object.hasOwn(tree, "truncated")).toBe(true);
		});
	});

	it("轴3·负控 · 删掉 truncated 字段 ⇒ 断言必须爆红（不是恒绿）", async () => {
		await withServer(oversizedWorld(), async (tool) => {
			const tree = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#30`,
				depth: "all",
			})) as TreePayload;
			// 变异 M90-2：抹掉截断记号（等价于"静默截断"的旧形态）
			const silent = { ...tree } as Partial<TreePayload>;
			Reflect.deleteProperty(silent, "truncated");
			expect(() => expect(Object.hasOwn(silent, "truncated")).toBe(true)).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 4：tree:true 与 method:"get_sub_issues" 同源
// ---------------------------------------------------------------------------

describe("guard: tree 别名同源（pi-onedev#90 轴4）", () => {
	it('轴4 · tree:true 与 method:"get_sub_issues" + depth:"all" 返回**逐字段相等**', async () => {
		await withServer(treeWorld(), async (tool) => {
			const viaTree = (await call(tool, {
				action: "get",
				ref: `${PROJECT}#10`,
				tree: true,
			})) as TreePayload;
			const viaMethod = (await call(tool, {
				action: "get",
				method: "get_sub_issues",
				ref: `${PROJECT}#10`,
				depth: "all",
			})) as TreePayload;
			expect(viaTree).toEqual(viaMethod);
			expect(viaTree.depth).toBe("all");
			expectLevels(viaTree.subIssues, THREE_LEVELS);
		});
	});

	it("轴4·负控 · tree:true 与不等价 method 同传 ⇒ VALIDATION 且零 HTTP", async () => {
		await withServer(treeWorld(), async (tool, srv) => {
			srv.reset();
			const payload = (await call(tool, {
				action: "get",
				ref: `${PROJECT}#10`,
				tree: true,
				method: "get_fields",
			})) as Record<string, unknown>;
			expect(String(payload.code)).toBe("VALIDATION");
			expect(String(payload.message)).toContain("tree");
			expect(srv.requests).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// 其余读法：get_comments / get_fields
// ---------------------------------------------------------------------------

describe("guard: method=get_comments / get_fields（pi-onedev#90）", () => {
	it("get_comments 复用评论窗口（totalCount/returned/truncated 形状不变）", async () => {
		await withServer(treeWorld(), async (tool) => {
			const payload = (await call(tool, {
				action: "get",
				method: "get_comments",
				ref: `${PROJECT}#11`,
			})) as Record<string, unknown>;
			expect(payload.totalCount).toBe(2);
			expect(payload.returned).toBe(2);
			expect(payload.truncated).toBe(false);
			expect((payload.comments as { content: string }[]).map((c) => c.content)).toEqual([
				"first",
				"second",
			]);
		});
	});

	it("get_fields 返回自定义字段值 + 规范 ref", async () => {
		await withServer(treeWorld(), async (tool) => {
			const payload = (await call(tool, {
				action: "get",
				method: "get_fields",
				ref: `${PROJECT}#11`,
			})) as Record<string, unknown>;
			expect(payload.ref).toBe(`${PROJECT}#11`);
			expect(payload.fields).toEqual({ Assignees: [] });
		});
	});
});
