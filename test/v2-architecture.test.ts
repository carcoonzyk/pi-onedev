/**
 * v2 架构升级单元测试：
 *   - Tier-1 onedev_issue（子母工单直挂、批量派生、树状全景回读）
 *   - 领域宪法的**去向**：pi-onedev#200 起不再注入系统提示词（只走应用抽屉 `mustReadRules`）
 *   - Codemode 沙箱编排引擎（decompose / getTree / closeBatch）
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DirectOneDevClient } from "../src/client.js";
import { closeBatch, decompose, getTree } from "../src/codemode.js";
import register from "../src/index.js";
import { issueRead } from "../src/issues/read-ops.js";
import { ONEDEV_PROTOCOL_SECTION } from "../src/protocol.js";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

let server: http.Server;
let client: DirectOneDevClient;

const PROJECTS = [{ id: 1, path: "my-proj", name: "my-proj" }];
let nextIssueId = 200;
let nextIssueNumber = 10;
const ISSUES: Array<{
	id: number;
	number: number;
	projectId: number;
	title: string;
	state: string;
}> = [
	{ id: 100, number: 1, title: "Parent Task", state: "Open", projectId: 1 },
	{ id: 101, number: 2, title: "Child 1", state: "Open", projectId: 1 },
	{ id: 102, number: 3, title: "Child 2", state: "Closed", projectId: 1 },
];
const LINKS: Array<{ id: number; sourceId: number; targetId: number; specId: number }> = [
	{ id: 1, sourceId: 100, targetId: 101, specId: 1 },
	{ id: 2, sourceId: 100, targetId: 102, specId: 1 },
];

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};

		if (url.pathname === "/~api/users/me") {
			reply(200, { id: 1, name: "alice" });
			return;
		}

		if (url.pathname === "/~api/projects" && req.method === "GET") {
			reply(200, PROJECTS);
			return;
		}

		if (url.pathname === "/~api/projects/1" && req.method === "GET") {
			reply(200, PROJECTS[0]);
			return;
		}

		if (url.pathname === "/~api/issues" && req.method === "GET") {
			const q = url.searchParams.get("query") ?? "";
			let rows = [...ISSUES];
			for (const m of q.matchAll(/"([A-Za-z]+)"\s+is\s+"((?:[^"\\]|\\.)*)"/g)) {
				const [, field, value] = m;
				if (field === "Project") {
					rows = rows.filter((i) => i.projectId === 1);
				} else if (field === "Number") {
					rows = rows.filter((i) => i.number === Number(value));
				}
			}
			reply(200, rows);
			return;
		}

		if (url.pathname === "/~api/issues" && req.method === "POST") {
			nextIssueId++;
			nextIssueNumber++;
			const newIssue = {
				id: nextIssueId,
				number: nextIssueNumber,
				projectId: 1,
				title: "Generated Subtask",
				state: "Open",
			};
			ISSUES.push(newIssue);
			reply(200, newIssue.id);
			return;
		}

		const fieldsMatch = /^\/~api\/issues\/(\d+)\/fields$/.exec(url.pathname);
		if (fieldsMatch && req.method === "GET") {
			reply(200, {});
			return;
		}

		const issueMatch = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
		if (issueMatch && req.method === "GET") {
			const id = Number(issueMatch[1]);
			const found = ISSUES.find((i) => i.id === id);
			if (found) reply(200, found);
			else reply(404, {});
			return;
		}

		const linksMatch = /^\/~api\/issues\/(\d+)\/links$/.exec(url.pathname);
		if (linksMatch && req.method === "GET") {
			const id = Number(linksMatch[1]);
			const related = LINKS.filter((l) => l.sourceId === id || l.targetId === id);
			reply(200, related);
			return;
		}

		if (url.pathname === "/~api/issue-links" && req.method === "POST") {
			LINKS.push({ id: LINKS.length + 1, sourceId: 100, targetId: nextIssueId, specId: 1 });
			reply(200, LINKS.length);
			return;
		}

		if (/^\/~api\/issues\/\d+\/state-transitions$/.test(url.pathname) && req.method === "POST") {
			reply(200, {});
			return;
		}

		reply(404, {});
	});

	await new Promise<void>((resolve) => server.listen(0, resolve));
	const port = (server.address() as AddressInfo).port;
	client = await startBusinessClient({ server: `http://127.0.0.1:${port}` });
});

afterAll(async () => {
	await stopServer(server);
});

describe("v2 架构升级：领域宪法的去向（pi-onedev#200）", () => {
	/**
	 * 🔴 机制反转的守卫：旧行为是 `before_agent_start` 往 `sections.onedev_protocol` 写宪法。
	 * 现在规矩面是抽屉 App 的 `mustReadRules`，系统提示词里不该再出现它。
	 * 变异靶点：把 `src/index.ts` 的注入 handler 加回去 ⇒ 本条点名 `sections` 判红。
	 */
	it("不再向系统提示词注入《OneDev 施工闭环宪法》（收纳到应用抽屉）", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const fakeApi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerTool: vi.fn(),
			// 宿主 API 的一等成员（/onedev-doctor 用它注册命令，pi-onedev#176）：假 api 必须
			// 建模真实注册面的全部入口，否则"命令注册接线"会因为夹具缺方法而红成假缺陷。
			registerCommand: vi.fn(),
		};

		register(fakeApi as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		expect([...handlers.keys()]).not.toContain("before_agent_start");

		// 铁律仍在场上，且仍只有一份原文（只换了投递通道，不是删规则）。
		expect(ONEDEV_PROTOCOL_SECTION).toContain("工单即施工事实唯一锚点");
		expect(ONEDEV_PROTOCOL_SECTION).toContain("关单前必读：独立 Reviewer 闭环");
	});
});

describe("v2 架构升级：Codemode 高阶编排引擎", () => {
	it("decompose 成功并发派生子任务并建立 Spec 1 关联", async () => {
		const result = await decompose(client, "my-proj#1", [
			{ title: "Subtask 1", description: "desc 1" },
			{ title: "Subtask 2", description: "desc 2" },
		]);

		expect(result.parentRef).toBe("my-proj#1");
		expect(result.subIssues).toHaveLength(2);
		expect(result.subIssues[0].title).toBe("Subtask 1");
		expect(result.subIssues[1].title).toBe("Subtask 2");
	});

	/**
	 * pi-onedev#218：`getTree` 不再是第二套树投影，而是**读面 `get_sub_issues` 的入口**。
	 * 判据因此不是"树长什么样"（那由 read-method 守卫在真求值器上钉），而是**逐键相等**：
	 * 两者必须是同一份输出，否则又一次出现"两套实现、只有一套可达"。
	 */
	it("getTree 与读面 get_sub_issues 逐键同一份输出（#218 单源）", async () => {
		const tree = JSON.parse(await getTree(client, "my-proj#1", { depth: 1 })) as {
			ref: string;
			number: number;
			depth: number | "all";
			subIssues: unknown[];
		};
		expect(tree.ref).toBe("my-proj#1");
		expect(tree.number).toBe(1);
		expect(tree.depth).toBe(1);
		const direct = await issueRead(client, {
			ref: "my-proj#1",
			method: "get_sub_issues",
			depth: 1,
			closedStates: ["Closed"],
		});
		expect(tree).toEqual(JSON.parse(direct));
	});

	it("closeBatch 正确批量关闭工单", async () => {
		const res = await closeBatch(client, ["my-proj#1"], { comment: "all green" });
		expect(res.total).toBe(1);
		expect(res.succeeded).toBe(1);
	});
});
