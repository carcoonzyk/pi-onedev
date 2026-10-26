/**
 * 守卫：语义化依赖读写 —— `blocked_by` / `blocking` 双向视角 + 关系式写入 + 自环守卫
 * （pi-onedev#91）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这四条轴各自都有"死法"
 * ---------------------------------------------------------------------------
 * 轴 1 方向：`#97` 给了 `Blocks` opposite 名 `Blocked By`，但两条边**共用同一个
 *   specId 3**，`GET /issues/{id}/links` 两侧都报 3 ⇒ 方向**只能**由 `sourceId ===
 *   thisIssueId` 本地推导。判据因此必须是「A 只有出边时，`blocked_by` 精确空集」这种
 *   **方向反证**（#85 形态）；只断言"能查到对端"会被任何对称实现骗过。
 * 轴 2 写入：`relation:"blocked_by"` 是否真的换算成 blocker/blocked，判据是
 *   **服务端收到的 POST body**（sourceId/targetId 精确值），不是函数签名。
 * 轴 3 自环：判据是**服务端全边数量精确不变** + 一次 POST 都没发生。仅断言
 *   `rejects` 会被"先写后抛"的实现骗过（变异 M2c 实证）。
 * 轴 4 peerState：与 `GET /issues/{id}` 的 state **对账**，并让世界状态流转后重读——
 *   写死 `Open` 与写死 `Closed` 各死一半。
 *
 * 判据基座是 `test/support/fake-links-server.ts`：真 HTTP + 可变 link 表（POST/DELETE
 * 真落库/真删除），所以"没写边""删空了"都是服务端事实。
 */
import { describe, expect, it } from "vitest";

import { type FakeLinksServer, startFakeLinksServer } from "../support/fake-links-server.js";
import type { EvalIssue, EvalLink } from "../support/issue-query-eval.js";

const { addLink, listLinks, removeLinkByRelation } = await import(
	new URL("../../dist/links.js", import.meta.url).href
);
const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "p";
/** A=10/#1(Open)、B=11/#2(Closed)、C=12/#3(Open)、ROOT=13/#4(Open)。 */
const A = 10;
const B_ID = 11;
const C = 12;
const ROOT = 13;
const SUB_EDGE: EvalLink = { id: 1, sourceId: ROOT, targetId: A, specId: 1 }; // ROOT 是 A 的父

function world(): EvalIssue[] {
	return [
		{ id: A, number: 1, title: "A", state: "Open", projectPath: PROJECT },
		{ id: B_ID, number: 2, title: "B", state: "Closed", projectPath: PROJECT },
		{ id: C, number: 3, title: "C", state: "Open", projectPath: PROJECT },
		{ id: ROOT, number: 4, title: "map", state: "Open", projectPath: PROJECT },
	];
}

/** `listLinks` 的一条边（判据只看这几个字段；`IssueLink` 原始字段也照旧存在）。 */
interface Edge {
	id: number;
	specId: number;
	sourceId: number;
	targetId: number;
	direction: "incoming" | "outgoing" | null;
	peerId: number | null;
	peerRef: string;
	peerState: string;
	open: boolean;
}

interface ToolDef {
	name?: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function actTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_act");
	if (!def) throw new Error("onedev_act not registered");
	return def;
}

async function call(tool: ToolDef, params: Record<string, unknown>): Promise<unknown> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text);
}

async function edgesOf(
	cli: FakeLinksServer["cli"],
	ref: string,
	view?: "blocked_by" | "blocking" | "all"
): Promise<Edge[]> {
	return (await listLinks(cli, { ref, ...(view ? { view } : {}) })) as unknown as Edge[];
}

/** 起一台假服务 + 把 env 指过去（工具层的 makeClient 走 env 解析链）。 */
async function withServer<T>(fn: (srv: FakeLinksServer) => Promise<T>): Promise<T> {
	const srv = await startFakeLinksServer({ issues: world(), links: [SUB_EDGE] });
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = `http://127.0.0.1:${new URL(srv.cli.server).port}`;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
		if (saved.server === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = saved.server;
		if (saved.token === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = saved.token;
	}
}

/** 精确枚举常量（typebox `StringEnum` → `{anyOf:[{const}]}`），用于钉工具面。 */
function enumConsts(param: unknown): unknown[] {
	const anyOf = (param as { anyOf?: { const?: unknown }[] } | undefined)?.anyOf ?? [];
	return anyOf.map((o) => o.const);
}

// ---------------------------------------------------------------------------
// 轴 1：方向由 sourceId 推导（specId 不携带方向）
// ---------------------------------------------------------------------------

describe("轴1 · A blocks B ⇒ blocked_by/blocking 各自只看到自己那一侧", () => {
	it("B.blocked_by = [A] incoming；A.blocking = [B] outgoing", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#2" });
			expect(srv.posts).toEqual([{ sourceId: A, targetId: B_ID, specId: 3 }]);

			const blockedBy = await edgesOf(srv.cli, "p#2", "blocked_by");
			expect(blockedBy).toHaveLength(1);
			expect(blockedBy[0]).toMatchObject({
				direction: "incoming",
				peerId: A,
				peerRef: "p#1",
				peerState: "Open",
				open: true,
				specId: 3,
			});

			const blocking = await edgesOf(srv.cli, "p#1", "blocking");
			expect(blocking).toHaveLength(1);
			expect(blocking[0]).toMatchObject({
				direction: "outgoing",
				peerId: B_ID,
				peerRef: "p#2",
				peerState: "Closed",
				open: false,
				specId: 3,
			});
		});
	});

	it("负控 · 视角互换必须精确空集（#85 形态：只有出边的票在 blocked_by 下不得出现）", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#2" });
			// A 相对 B 只有出边；它那条 spec1 入边（ROOT→A）也不属于阻塞视角。
			expect(await edgesOf(srv.cli, "p#1", "blocked_by")).toHaveLength(0);
			// B 只有入边 ⇒ blocking 精确 0（对称实现会在这里返回 A）
			expect(await edgesOf(srv.cli, "p#2", "blocking")).toHaveLength(0);
		});
	});

	it("all 视角不静默丢边：spec1 + spec3 都在，方向各自正确", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#2" });
			const all = await edgesOf(srv.cli, "p#1", "all");
			expect(all.map((e) => [e.id, e.specId, e.direction, e.peerRef])).toEqual([
				[SUB_EDGE.id, 1, "incoming", "p#4"],
				[SUB_EDGE.id + 1, 3, "outgoing", "p#2"],
			]);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 2：语义化写入的角色换算 + 删除后精确空集
// ---------------------------------------------------------------------------

describe("轴2 · relation 换算成 blocker/blocked，remove 后回读精确空集", () => {
	it("relation:blocked_by ⇒ POST {sourceId: 对端, targetId: 主体}", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocked_by", source: "p#3", target: "p#1" });
			// C 被 A 阻塞 ⇒ A 是 blocker(source)，C 是 blocked(target)
			expect(srv.posts).toEqual([{ sourceId: A, targetId: C, specId: 3 }]);
			const edges = await edgesOf(srv.cli, "p#3", "blocked_by");
			expect(edges).toHaveLength(1);
			expect(edges[0]).toMatchObject({ direction: "incoming", peerId: A, peerRef: "p#1" });
		});
	});

	it("remove relation:blocked_by ⇒ blocked_by 精确 0，且服务端只剩未涉及的那条边", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocked_by", source: "p#3", target: "p#1" });
			const before = await edgesOf(srv.cli, "p#3", "blocked_by");
			expect(before).toHaveLength(1);
			expect(srv.links).toHaveLength(2);

			const removal = await removeLinkByRelation(srv.cli, {
				ref: "p#3",
				target: "p#1",
				relation: "blocked_by",
			});
			expect(removal.removedLinkIds).toEqual([before[0].id]);
			expect(srv.deletes).toEqual([before[0].id]);

			// 验收轴 2：精确空集（不是 len>=0），双向都空。
			expect(await edgesOf(srv.cli, "p#3", "blocked_by")).toHaveLength(0);
			expect(await edgesOf(srv.cli, "p#1", "blocking")).toHaveLength(0);
			// 精确计数：只掉了被 relation 点名的那条，spec1 父子边未被误删。
			expect(srv.links.map((l) => l.id)).toEqual([SUB_EDGE.id]);
		});
	});

	it("显式 specId 旧形态保留（不传 relation 时按原样写 source/target）", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { source: "p#1", target: "p#2", specId: 3 });
			expect(srv.posts).toEqual([{ sourceId: A, targetId: B_ID, specId: 3 }]);
			expect(await edgesOf(srv.cli, "p#2", "blocked_by")).toHaveLength(1);
		});
	});

	it("relation 与矛盾的 specId 同时给出 ⇒ 拒绝且零写（不静默择一）", async () => {
		await withServer(async (srv) => {
			await expect(
				addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#2", specId: 1 })
			).rejects.toThrow(/冲突/);
			expect(srv.posts).toHaveLength(0);
			expect(srv.links).toHaveLength(1);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 3：自环守卫（拒绝 + 零写 + 全边数量精确不变）
// ---------------------------------------------------------------------------

describe("轴3 · 自环拒绝且不得产生任何 link", () => {
	it("relation:blocking p#1 → p#1 ⇒ 拒绝，服务端全边数量精确不变", async () => {
		await withServer(async (srv) => {
			const baseline = srv.edgesOf(A).length; // 1（spec1 父子边）
			expect(baseline).toBe(1);

			await expect(
				addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#1" })
			).rejects.toThrow(/不能将工单链接到自身/);

			// 验收轴 3 的主判据：**回读全边数量精确不变**（"先写后抛"的实现死在这里）
			expect(srv.links).toHaveLength(baseline); // 全表精确不变
			expect(srv.edgesOf(A)).toHaveLength(baseline); // 该票全边精确不变
			expect(await edgesOf(srv.cli, "p#1", "all")).toHaveLength(baseline); // 回读也精确不变
			expect(srv.posts).toHaveLength(0); // 连 POST 都没发生
		});
	});

	it("自环的两种写法（p#1 与 #1 + project）同样拒绝 —— 判据是解析后的 id", async () => {
		await withServer(async (srv) => {
			await expect(
				addLink(srv.cli, {
					relation: "blocked_by",
					source: "p#1",
					target: "#1",
					defaultProject: PROJECT,
				})
			).rejects.toThrow(/不能将工单链接到自身/);
			expect(srv.posts).toHaveLength(0);
			expect(srv.links).toHaveLength(1);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 4：peerState 与 GET /issues/{id} 对账（不写死状态）
// ---------------------------------------------------------------------------

describe("轴4 · peerState 与对端 wire state 逐一相等", () => {
	it("世界状态流转后重读必须跟着变（写死 Open / 写死 Closed 各死一半）", async () => {
		await withServer(async (srv) => {
			await addLink(srv.cli, { relation: "blocking", source: "p#1", target: "p#2" });

			const first = (await edgesOf(srv.cli, "p#2", "blocked_by"))[0];
			const wireA = await srv.cli.get<{ state: string }>(`/issues/${first.peerId}`);
			expect(first.peerState).toBe(wireA.state); // 对账，不写死
			expect(first.peerState).toBe("Open");
			expect(first.open).toBe(true);

			// 让 A 关闭 ⇒ 同一条边的 peerState 必须变（缓存 state 或硬编码都会红）
			const target = srv.issues.find((i) => i.id === A);
			if (!target) throw new Error("fixture issue A missing");
			target.state = "Closed";
			const again = (await edgesOf(srv.cli, "p#2", "blocked_by"))[0];
			expect(again.peerState).toBe("Closed");
			expect(again.open).toBe(false);
			expect(again.peerId).toBe(first.peerId);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 5：工具面（schema 暴露 + 派发真的把 view/relation 递到 ops）
// ---------------------------------------------------------------------------

describe("轴5 · onedev_act 的 link 面暴露 view/relation", () => {
	it("schema 枚举精确：view = blocked_by|blocking|all；relation = blocked_by|blocking", () => {
		const props = actTool().parameters?.properties ?? {};
		expect(enumConsts(props.view)).toEqual(["blocked_by", "blocking", "all"]);
		expect(enumConsts(props.relation)).toEqual(["blocked_by", "blocking"]);
	});

	it("add relation → list view → remove relation 全链路可用", async () => {
		await withServer(async (srv) => {
			const tool = actTool();
			await call(tool, {
				action: "link",
				linkAction: "add",
				relation: "blocked_by",
				source: "p#3",
				target: "p#1",
			});
			expect(srv.posts).toEqual([{ sourceId: A, targetId: C, specId: 3 }]);

			const listed = (await call(tool, {
				action: "link",
				linkAction: "list",
				ref: "p#3",
				view: "blocked_by",
			})) as Edge[];
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({ direction: "incoming", peerRef: "p#1", peerState: "Open" });

			const removed = (await call(tool, {
				action: "link",
				linkAction: "remove",
				ref: "p#3",
				target: "p#1",
				relation: "blocked_by",
			})) as { removedLinkIds: number[] };
			expect(removed.removedLinkIds).toEqual([listed[0].id]);
			expect(srv.links.map((l) => l.id)).toEqual([SUB_EDGE.id]);
		});
	});
});
