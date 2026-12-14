/**
 * 守卫：`link list` 的 `hint` 必须按 **specId 真名** 说话，方向性措辞只属于 `Blocks`(3)
 * （pi-onedev#202）。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * `hint` 曾只按方向二分：outgoing ⇒ "it blocks"，incoming ⇒ "blocked by"。于是
 * `Related`(2) 与 `Sub Issues`(1) 的边都被描述成阻塞关系 —— 与 `view:"blocking"`
 * （只留 spec 3 出边）自相矛盾：`pi-app-drawer#78` 里 spec 2 的边声称 "it blocks
 * pi-codemode#1"，而同一视图 `view:"blocking"` 精确回 `[]`。票据评论区还实证了
 * spec 1 的六条子票边同样被写成 "it blocks"。
 *
 * ---------------------------------------------------------------------------
 * 判据为什么这样写
 * ---------------------------------------------------------------------------
 * 轴 1（按 spec 选词）：每条断言都钉 **spec 名 + 禁止词**，只断言 "hint 非空" 会被
 *   任何实现骗过。禁止词用精确短语 `/it blocks/` 与 `/blocked by/`，避免把
 *   "Related 是对称关系" 这种正话误伤。
 * 轴 2（自证）：`view:"blocking"` 与 `view:"all"` 的差异必须**由 hint 自己说明** ——
 *   断言「`all` 里说 "it blocks" 的 peer 集合」与「`blocking` 视图的 peer 集合」
 *   **双向相等**（不是包含，也不取样前 N 条）。
 * 轴 3（到达用户面）：hint 由 `listLinks` 生成，但用户读的是工具信封 ⇒ 至少一个
 *   用例走 `onedev_issue(action:"link", linkAction:"list")`，钉住 hint 原样出现在 JSON 里。
 */
import { describe, expect, it } from "vitest";

import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import { type FakeLinksServer, startFakeLinksServer } from "../support/fake-links-server.js";
import type { EvalIssue, EvalLink } from "../support/issue-query-eval.js";

const { listLinks } = await import(new URL("../../dist/links.js", import.meta.url).href);
const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "p";
/** A=10/#1、B=11/#2、C=12/#3、ROOT=13/#4（A 的父）、D=14/#5、E=15/#6。 */
const A = 10;
const B = 11;
const C = 12;
const ROOT = 13;
const D = 14;

/**
 * 一个五面世界：spec 1（父子，双向都出现）、spec 2（对称）、spec 3（阻塞，双向）、
 * spec 5（实例自定义）。
 */
const LINKS: EvalLink[] = [
	{ id: 1, sourceId: ROOT, targetId: A, specId: 1 }, // A 的父是 ROOT（A 侧 incoming）
	{ id: 2, sourceId: A, targetId: C, specId: 2 }, // A ↔ C 关联（由 A 看是 outgoing）
	{ id: 3, sourceId: A, targetId: B, specId: 3 }, // A 阻塞 B（A outgoing）
	{ id: 4, sourceId: B, targetId: C, specId: 3 }, // B 阻塞 C（由 B 看是 outgoing）
	{ id: 5, sourceId: A, targetId: D, specId: 5 }, // 实例自定义 spec
];

function world(): EvalIssue[] {
	return [
		{ id: A, number: 1, title: "A", state: "Open", projectPath: PROJECT },
		{ id: B, number: 2, title: "B", state: "Closed", projectPath: PROJECT },
		{ id: C, number: 3, title: "C", state: "Open", projectPath: PROJECT },
		{ id: ROOT, number: 4, title: "map", state: "Open", projectPath: PROJECT },
		{ id: D, number: 5, title: "D", state: "Open", projectPath: PROJECT },
	];
}

interface Edge {
	specId: number;
	direction: "incoming" | "outgoing" | null;
	peerRef: string;
	hint: string;
}

interface ToolDef {
	name?: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

async function edgesOf(
	cli: FakeLinksServer["cli"],
	ref: string,
	view?: "blocked_by" | "blocking" | "all"
): Promise<Edge[]> {
	return (await listLinks(cli, { ref, ...(view ? { view } : {}) })) as unknown as Edge[];
}

async function withServer<T>(fn: (srv: FakeLinksServer) => Promise<T>): Promise<T> {
	const srv = await startFakeLinksServer({ issues: world(), links: LINKS });
	installBusinessEnv({ server: `http://127.0.0.1:${new URL(srv.cli.server).port}` });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

/** 关系边面在 pi-onedev#213 之后住 `onedev_issue`（同工单域、同信封）。 */
function issueTool(): ToolDef {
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

async function callTool(params: Record<string, unknown>): Promise<unknown> {
	const res = await issueTool().execute("t", params);
	return JSON.parse(res.content[0].text);
}

// ---------------------------------------------------------------------------
// 轴 1：hint 按 specId 真名选词，方向性措辞只属于 Blocks(3)
// ---------------------------------------------------------------------------

describe("轴1 · spec 2 Related（对称）不得被描述成阻塞", () => {
	it("outgoing 侧：说 Related(2) 且不含 it blocks / blocked by", async () => {
		await withServer(async (srv) => {
			const [edge] = (await edgesOf(srv.cli, "p#1", "all")).filter((e) => e.specId === 2);
			expect(edge.direction).toBe("outgoing");
			expect(edge.peerRef).toBe("p#3");
			expect(edge.hint).toContain("Related(2)");
			expect(edge.hint).toContain("symmetric");
			expect(edge.hint).not.toMatch(/it blocks/);
			expect(edge.hint).not.toMatch(/blocked by/);
		});
	});

	it("incoming 侧（同一 specId、反方向）：同样只有对称措辞", async () => {
		await withServer(async (srv) => {
			const [edge] = (await edgesOf(srv.cli, "p#3", "all")).filter((e) => e.specId === 2);
			expect(edge.direction).toBe("incoming");
			expect(edge.peerRef).toBe("p#1");
			expect(edge.hint).toContain("Related(2)");
			expect(edge.hint).not.toMatch(/it blocks/);
			expect(edge.hint).not.toMatch(/blocked by/);
		});
	});
});

describe("轴1 · spec 1 Sub Issues 用父子措辞，不是 blocks", () => {
	it("父侧 outgoing：Sub Issues(1) + parent 语义；入边（子侧）不出现阻塞措辞", async () => {
		await withServer(async (srv) => {
			const [out] = (await edgesOf(srv.cli, "p#4", "all")).filter((e) => e.specId === 1);
			expect(out.direction).toBe("outgoing");
			expect(out.hint).toContain("Sub Issues(1)");
			expect(out.hint).toContain("parent side");
			expect(out.hint).not.toMatch(/it blocks/);

			const [inn] = (await edgesOf(srv.cli, "p#1", "all")).filter((e) => e.specId === 1);
			expect(inn.direction).toBe("incoming");
			expect(inn.hint).toContain("Sub Issues(1)");
			expect(inn.hint).toContain("p#4");
			expect(inn.hint).not.toMatch(/it blocks/);
		});
	});
});

describe("轴1 · spec 3 Blocks 保留方向措辞（唯一允许说 it blocks 的 spec）", () => {
	it("outgoing ⇒ it blocks；incoming ⇒ blocked by；两者都点 Blocks(3)", async () => {
		await withServer(async (srv) => {
			const [out] = (await edgesOf(srv.cli, "p#1", "all")).filter((e) => e.specId === 3);
			expect(out.direction).toBe("outgoing");
			expect(out.hint).toContain("Blocks(3)");
			expect(out.hint).toBe(
				`this issue is the SOURCE side of Blocks(3) (it blocks ${out.peerRef})`
			);

			const [inn] = (await edgesOf(srv.cli, "p#2", "all")).filter(
				(e) => e.specId === 3 && e.direction === "incoming"
			);
			expect(inn.hint).toContain("Blocks(3)");
			expect(inn.hint).toBe(
				`this issue is the TARGET side of Blocks(3) (blocked by ${inn.peerRef})`
			);
		});
	});
});

describe("轴1 · 表外 specId 只报数字并指向实例文档", () => {
	it("spec 5：标注实例自定义，不替它猜阻塞方向", async () => {
		await withServer(async (srv) => {
			const [edge] = (await edgesOf(srv.cli, "p#1", "all")).filter((e) => e.specId === 5);
			expect(edge.hint).toContain("spec 5");
			expect(edge.hint).toContain("实例自定义");
			expect(edge.hint).toContain("docs/agents/issue-tracker.md");
			expect(edge.hint).not.toMatch(/it blocks/);
			expect(edge.hint).not.toMatch(/blocked by/);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 2：view:blocking 与 view:all 的差异由 hint 自证（双向集合相等，全域扫描）
// ---------------------------------------------------------------------------

describe("轴2 · 只有 genuinely 阻塞边才说 it blocks（all ↔ blocking 双向对账）", () => {
	it("全域：所有票 × all 视图里说 it blocks 的 peer 集合 == blocking 视图的 peer 集合", async () => {
		await withServer(async (srv) => {
			const refs = ["p#1", "p#2", "p#3", "p#4", "p#5"];
			let sawBlocks = 0;
			for (const ref of refs) {
				const all = await edgesOf(srv.cli, ref, "all");
				const blocking = await edgesOf(srv.cli, ref, "blocking");
				const claims = all.filter((e) => /it blocks/.test(e.hint)).map((e) => e.peerRef);
				// 双向对账：声称阻塞的边 ⇔ blocking 视图可见的边（顺序无关、逐条唯一）。
				expect([...claims].sort()).toEqual([...blocking.map((e) => e.peerRef)].sort());
				// blocking 视图只留 spec 3 出边，且其 hint 必须声称阻塞。
				for (const e of blocking) {
					expect(e.specId).toBe(3);
					expect(e.direction).toBe("outgoing");
					expect(e.hint).toMatch(/it blocks/);
				}
				// 非 spec 3 的边一条都不许说 it blocks（全量，不取样）。
				for (const e of all.filter((x) => x.specId !== 3)) {
					expect(e.hint, `spec ${e.specId} 的边不得声称阻塞`).not.toMatch(/it blocks/);
					expect(e.hint, `spec ${e.specId} 的边不得声称被阻塞`).not.toMatch(/blocked by/);
				}
				sawBlocks += claims.length;
			}
			// 反空集：世界里真有阻塞边，否则上面的对账是双向空集恒真。
			expect(sawBlocks).toBeGreaterThan(0);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 3：hint 原样到达工具信封（票据实证的用户面）
// ---------------------------------------------------------------------------

describe("轴3 · onedev_issue(action:link, linkAction:list) 的 hint 与 listLinks 同源", () => {
	it("spec 2 的边在工具信封里也是对称措辞（复现 pi-app-drawer#78 的历史谎话）", async () => {
		await withServer(async () => {
			const res = (await callTool({
				action: "link",
				linkAction: "list",
				ref: "p#1",
				view: "all",
			})) as {
				edges?: Edge[];
			};
			// 信封形状：link list 返回数组（或 {edges}），两种形态都按「逐边」取。
			const edges: Edge[] = Array.isArray(res) ? (res as unknown as Edge[]) : (res.edges ?? []);
			expect(edges.length).toBeGreaterThanOrEqual(4);
			const related = edges.filter((e) => e.specId === 2);
			expect(related).toHaveLength(1);
			expect(related[0].hint).toContain("Related(2)");
			expect(related[0].hint).not.toMatch(/it blocks/);
		});
	});
});
