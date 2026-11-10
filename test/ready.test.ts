/**
 * Directional blocking semantics for onedev_ready (issue pi-onedev#2) +
 * wayfinder map exclusion / leaf-only frontier (pi-onedev#32).
 *
 * pi-onedev#96: 本文件的夹具从"假 client（直接吐数组）"迁到**真 HTTP 假服务端**
 * （`test/support/fake-issues-server.ts`）。这不是为了好看——旧的假 client 让
 * `getPaged()` 直接返回 `data.open`，于是"服务端过滤"这一整层在测试里根本不存在；
 * 下推之后那种夹具会退化成恒真。现在 query 真的被解析求值，改坏即 406。
 *
 * pi-onedev#72: 阻塞轴也下推成谓词，且**方向由 link 名字决定**
 * （`"Blocked By"` = 入边：别人阻塞我；`"Blocks"` = 出边：我阻塞别人）。
 * 旧夹具用 `specId: 5` 表达"某个阻塞 spec"——那套数字 id 契约已被本票删除，
 * 方向性判据改钉在名字上（同一个语义，单一真相源）。
 *
 * 每条用例保留原有的语义判据（方向性 / 地图排除 / 叶子性），并额外钉住 1 请求。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "./support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "./support/issue-query-eval.js";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

// 传输归属判据（pi-onedev#175 轮 6）：业务档自己证明它拿到的是真 UDS 客户端。
// 与客户端的类型引用分开取值：`instanceof` 需要**类**，而不是类型别名。
const { UdsOneDevClient } = (await import("../dist/uds/client.js")) as {
	UdsOneDevClient: new (...args: never[]) => object;
};
const { DirectOneDevClient } = (await import("../dist/client.js")) as {
	DirectOneDevClient: new (...args: never[]) => object;
};

const readyUrl = new URL("../dist/ready.js", import.meta.url).pathname;
const { readyIssues, hasSubIssueChildren, SPEC_SUB_ISSUES } = await import(readyUrl);
type ReadyIssue = import("../dist/ready.js").ReadyIssue;

const PROJECT = "demo";

const issue = (id: number, number: number, over: Partial<EvalIssue> = {}): EvalIssue => ({
	id,
	number,
	title: `issue ${number}`,
	state: "Open",
	projectPath: PROJECT,
	...over,
});

const link = (id: number, sourceId: number, targetId: number, specId: number): EvalLink => ({
	id,
	sourceId,
	targetId,
	specId,
});

async function withServer<T>(
	world: { issues: EvalIssue[]; links: EvalLink[] },
	fn: (cli: Client, requests: { method: string; path: string }[]) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssues(world);
	try {
		return await fn(srv.cli, srv.requests);
	} finally {
		await srv.close();
	}
}

describe("blocking direction semantics via readyIssues (pi-onedev#2 → #72)", () => {
	it("SOURCE-side open neighbor does NOT block (issue#2 regression)", async () => {
		const world = {
			issues: [issue(10, 1), issue(20, 2)],
			links: [link(1, 10, 20, 3)], // 10 is the SOURCE ⇒ 10 blocks 20, never the reverse
		};
		await withServer(world, async (cli, requests) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.readyCount).toBe(1);
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([1]);
			// 方向由 `"Blocked By"`（入边）决定，故 source 侧的邻居连一眼都不必看。
			expect(requests.filter((p) => /^\/~api\/issues\/\d+$/.test(p.path))).toEqual([]);
			expect(requests.length).toBe(1);
		});
	});

	it("TARGET-side open neighbor DOES block", async () => {
		const world = {
			issues: [issue(10, 1), issue(20, 2, { projectPath: "other" })],
			links: [link(1, 20, 10, 3)], // incoming: 20 (另一项目) blocks 10
		};
		await withServer(world, async (cli) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.readyCount).toBe(0);
			expect(r.issues).toEqual([]);
			expect(r.checked, "被阻塞的候选行在服务端就被排除，客户端连行都看不到").toBe(0);
		});
	});

	it("CLOSED neighbor does not block on EITHER side", async () => {
		const world = {
			issues: [issue(10, 1), issue(30, 3, { state: "Closed" }), issue(31, 4, { state: "Closed" })],
			links: [
				link(1, 30, 10, 3), // incoming from a CLOSED issue
				link(2, 10, 31, 3), // outgoing to a CLOSED issue
			],
		};
		await withServer(world, async (cli) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.readyCount).toBe(1);
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([1]);
		});
	});

	it("multi-terminal instances: a non-closedStates neighbor still blocks", async () => {
		const world = {
			issues: [issue(10, 1), issue(20, 2, { state: "Discarded" })],
			links: [link(1, 20, 10, 3)],
		};
		await withServer(world, async (cli) => {
			const stillNonTerminal = await readyIssues(cli, {
				project: PROJECT,
				closedStates: ["Closed"],
				verbose: true,
			});
			// Discarded 不在 closedStates ⇒ 它自己就是开放叶子（可认领），且仍阻塞 10。
			expect(
				stillNonTerminal.issues.map((i: ReadyIssue) => i.number),
				"Discarded 不在 closedStates ⇒ 它是候选、且仍算开放阻塞"
			).toEqual([2]);
			const terminal = await readyIssues(cli, {
				project: PROJECT,
				closedStates: ["Closed", "Discarded"],
				verbose: true,
			});
			expect(
				terminal.issues.map((i: ReadyIssue) => i.number),
				"Discarded 纳入终态后即不再阻塞，10 变成可认领"
			).toEqual([1]);
		});
	});
});

describe("wayfinder map exclusion and leaf-only frontier (pi-onedev#32 / #153)", () => {
	it("hasSubIssueChildren detects parent issues with spec 1 Sub Issues", () => {
		expect(SPEC_SUB_ISSUES).toBe(1);
		const parentLinks = [link(1, 1, 10, 1)];
		// Parent side (sourceId === 1) has sub-issues
		expect(hasSubIssueChildren(parentLinks, 1)).toBe(true);
		// Child side (targetId === 10) does NOT have sub-issues
		expect(hasSubIssueChildren(parentLinks, 10)).toBe(false);
		// Non-spec-1 links do not count as sub-issues
		expect(hasSubIssueChildren([link(2, 1, 10, 3)], 1)).toBe(false);
		// Self-links are ignored
		expect(hasSubIssueChildren([link(3, 1, 1, 1)], 1)).toBe(false);
	});

	it("excludes wayfinder map by `Type` even when it has no links yet (server-side, still 1 request)", async () => {
		const world = {
			issues: [
				// 真实地图标题形态（`pi-onedev#84`）：标题里**没有** wayfinder 字样，身份在字段里。
				issue(1, 1, {
					title: "pi-onedev issue 域能力收敛：从「能用」到「无旁路可用」",
					type: ["wayfinder", "map"],
				}),
				issue(2, 2, { title: "Ticket 1" }),
				issue(3, 3, { title: "Ticket 2" }),
			],
			links: [] as EvalLink[],
		};
		await withServer(world, async (cli, requests) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.readyCount).toBe(2);
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([2, 3]);
			// 排除是**服务端字段谓词**，客户端零 per-issue 跟单：恒 1 请求。
			expect(requests.length).toBe(1);
			expect(requests[0].path).toBe("/~api/issues");
		});
	});

	it("map exclusion is member-based on `Type`: research role is NOT excluded", async () => {
		const world = {
			issues: [
				// 身份只在多值 `Type` 里（pi-onedev#155：`Type` 是唯一承载）。
				issue(1, 1, {
					title: "pi-onedev issue 域能力收敛：从「能用」到「无旁路可用」",
					type: ["wayfinder", "map"],
				}),
				issue(2, 2, { title: "Ticket 1" }),
				issue(3, 3, { title: "Ticket 2" }),
				// 同族的 **非** 地图角色（research）不得被排除（成员判定是 `map`，不是 `wayfinder`）。
				issue(4, 4, { title: "Research 票", type: ["Bug", "wayfinder", "research"] }),
			],
			links: [] as EvalLink[],
		};
		await withServer(world, async (cli, requests) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([2, 3, 4]);
			expect(requests.length).toBe(1);
		});
	});

	it("negative control: 标题里的 `wayfinder: map` 不再决定身份（字段为空 ⇒ 照常进前沿）", async () => {
		const world = {
			issues: [
				// 老式标题 + 空字段：旧实现会把它当地图挡掉，新判据必须**不再**看标题。
				issue(1, 1, { title: "[wayfinder:map] Legacy Roadmap" }),
				issue(2, 2, { title: "Ticket 1" }),
			],
			links: [] as EvalLink[],
		};
		await withServer(world, async (cli) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([1, 2]);
		});
	});

	it("excludes parent issue with spec 1 Sub Issues child edges (server-side, no field needed)", async () => {
		const world = {
			issues: [
				issue(1, 1, { title: "Root Milestone Planning" }),
				issue(10, 10, { title: "Implement feature A" }),
				issue(11, 11, { title: "Implement feature B" }),
			],
			links: [link(101, 1, 10, 1), link(102, 1, 11, 1)],
		};
		await withServer(world, async (cli, requests) => {
			const r = await readyIssues(cli, { project: PROJECT, verbose: true });
			expect(r.readyCount).toBe(2);
			expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([10, 11]);
			// 叶子性已下推：父工单在**服务端**就被排除，故客户端根本没看见它。
			expect(r.checked).toBe(2);
			expect(requests.some((p) => p.path.endsWith("/links"))).toBe(false);
		});
	});

	it("full Wayfinder scenario: map excluded, blocked child excluded, assigned excluded, only unblocked leaf ready", async () => {
		const map = issue(1, 1, { title: "LivingMemory 架构定稿", type: ["wayfinder", "map"] });
		const ticketA = issue(10, 10, { title: "Research DB Schema" });
		const ticketB = issue(11, 11, { title: "Build Migration" });
		const ticketC = issue(12, 12, { title: "Setup Test Pipeline", assignees: ["carcoonzyk"] });
		const emptyMap = issue(20, 20, {
			title: "Uncharted Area（空地图）",
			type: ["wayfinder", "map"],
		});
		const world = {
			issues: [map, ticketA, ticketB, ticketC, emptyMap],
			links: [
				link(1, 1, 10, 1),
				link(2, 1, 11, 1),
				link(3, 1, 12, 1),
				// Ticket A blocks Ticket B (spec 3 Blocks: blocker 置 source ⇒ B 的入边)
				link(50, 10, 11, 3),
			],
		};
		const srv = await startFakeIssues(world);
		try {
			// 1. Ticket A still Open: only Ticket A is ready
			const r1 = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			expect(r1.readyCount).toBe(1);
			expect(r1.issues.map((i: ReadyIssue) => i.number)).toEqual([10]);

			// 2. When Ticket A is Closed: Ticket B becomes unblocked and enters the frontier
			srv.setIssues([map, ticketB, ticketC, emptyMap, issue(10, 10, { state: "Closed" })]);
			srv.reset();
			const r2 = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			expect(r2.readyCount).toBe(1);
			expect(r2.issues.map((i: ReadyIssue) => i.number)).toEqual([11]);
		} finally {
			await srv.close();
		}
	});

	// pi-onedev#175 轮 6：代表性业务档自证传输归属 —— 夹具给的是 makeClient() 的产物，
	// 而工厂已无 env 开关（恒 UDS）。这条断言不靠语法：它看的是**实例与真实往返**。
	it("传输归属：业务客户端是真 UDS（不是 Direct），且请求真的打到假上游", async () => {
		const world = { issues: [issue(10, 1)], links: [] as EvalLink[] };
		await withServer(world, async (cli, requests) => {
			expect(cli, "业务用例拿到了 Direct 客户端 —— 业务回归离开了生产默认 UDS").not.toBeInstanceOf(
				DirectOneDevClient
			);
			expect(cli).toBeInstanceOf(UdsOneDevClient);
			const r = await readyIssues(cli, { project: PROJECT });
			expect(r.readyCount).toBe(1);
			expect(requests.length, "业务调用没有打到假上游（没走 UDS 链路）").toBeGreaterThan(0);
		});
	});
});
