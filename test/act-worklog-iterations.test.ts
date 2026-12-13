/**
 * 判据：工单**敏捷排期与工时面**（pi-onedev#65；pi-onedev#214 起调用面 = `onedev_plan`
 * 的 `iterations` / `worklog` 两个 action —— 旧 `onedev_act` 已硬切退场）。
 *
 * ---------------------------------------------------------------------------
 * 每个轴为什么这样断言
 * ---------------------------------------------------------------------------
 * 1. **排期** `POST /issues/{id}/iterations` 的实体体是 `List<Long>`——JSON **数组本身**
 *    （不是 `{iterationIds:[...]}`）。夹具断言 `iterationsPosts[0].body` 深等于
 *    `[7, 9]`，任何"包一层对象"的实现都会在这里判红（服务端会 400/415）。
 *    `unschedule` 的语义是**空数组**（清空所属迭代），不是 DELETE。
 * 2. **预估工时** `POST /issues/{id}/own-estimated-time` 的实体体是**裸 JSON 整数**。
 *    断言落在**原始请求体字符串** `"120"` 上：写成 `{"minutes":120}` 时服务端
 *    反序列化失败，而只看"函数被调用过"的断言完全失明。
 * 3. **工时流水** `POST /issue-works` 的 `@ManyToOne` 字段经 Hibernate introspector
 *    改名成 `issueId`/`userId`（实测：嵌套 `{issue:{id}}` 会 400 `Unrecognized field`）。
 *    断言键集合**恰好**是 `["issueId","minutes","note","userId"]`。
 * 4. **能力缺口 ≠ 失败**：无订阅实例回 406。判据是返回体 `{ok:false,
 *    diagnosis:"unavailable", missing:[...]}` 而**不是**错误信封（无 `status:"error"`）。
 *    403（真无权限）必须仍然走错误信封且 `code:"AUTH"`——两条路不能合并。
 */
import { describe, expect, it } from "vitest";

import { installBusinessEnv } from "./support/business-runtime-fixture.js";
import { type FakeActServer, startFakeActServer } from "./support/fake-act-server.js";

const { default: register } = await import(new URL("../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const ISSUE_ID = 1404;
const ISSUE_NUMBER = 64;
const REF = `${PROJECT}#${ISSUE_NUMBER}`;

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadTool(name: string): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === name);
	if (!def) throw new Error(`${name} not registered`);
	return def;
}

async function withActServer<T>(
	opts: Parameters<typeof startFakeActServer>[0],
	fn: (srv: FakeActServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeActServer(opts);
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

async function callTool(
	name: string,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await loadTool(name).execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const issue = {
	id: ISSUE_ID,
	number: ISSUE_NUMBER,
	title: "排期与工时",
	state: "Open",
	projectPath: PROJECT,
};

describe("#65 迭代排期", () => {
	it("schedule 发送 List<Long> 数组本体（不是包一层对象）", async () => {
		await withActServer(
			{
				issues: [issue],
				iterations: [
					{ id: 7, name: "Sprint 7" },
					{ id: 9, name: "Sprint 9" },
				],
			},
			async (srv) => {
				const r = await callTool("onedev_plan", {
					action: "iterations",
					iterationAction: "schedule",
					ref: REF,
					iterationIds: [7, 9],
				});
				expect(srv.iterationsPosts).toHaveLength(1);
				expect(srv.iterationsPosts[0].issueId).toBe(ISSUE_ID);
				expect(srv.iterationsPosts[0].body).toEqual([7, 9]);
				expect(r.iterationIds).toEqual([7, 9]);
				expect(r.number).toBe(ISSUE_NUMBER);
			}
		);
	});

	it("unschedule 发空数组（语义是清空，不是 DELETE）", async () => {
		await withActServer({ issues: [issue], issueIterations: { [ISSUE_ID]: [7] } }, async (srv) => {
			const r = await callTool("onedev_plan", {
				action: "iterations",
				iterationAction: "unschedule",
				ref: REF,
			});
			expect(srv.iterationsPosts[0].body).toEqual([]);
			expect(r.iterationIds).toEqual([]);
			expect(srv.requests.every((q) => q.method !== "DELETE")).toBe(true);
		});
	});

	it("list 读工单所属迭代（brief 形状）", async () => {
		await withActServer(
			{
				issues: [issue],
				iterations: [{ id: 7, name: "Sprint 7" }],
				issueIterations: { [ISSUE_ID]: [7] },
			},
			async () => {
				const r = await callTool("onedev_plan", {
					action: "iterations",
					iterationAction: "list",
					ref: REF,
				});
				const list = r.iterations as { id: number; name: string }[];
				expect(list).toHaveLength(1);
				expect(list[0]).toMatchObject({ id: 7, name: "Sprint 7" });
				expect(r.totalCount).toBe(1);
			}
		);
	});

	it("入参校验：schedule 缺 iterationIds 在零请求下 VALIDATION", async () => {
		await withActServer({ issues: [issue] }, async (srv) => {
			const r = await callTool("onedev_plan", {
				action: "iterations",
				iterationAction: "schedule",
				ref: REF,
			});
			expect(r.status).toBe("error");
			expect(r.code).toBe("VALIDATION");
			expect(srv.requests).toHaveLength(0);
		});
	});
});

describe("#65 预估工时与消耗流水", () => {
	it("estimate 的实体体是裸 JSON 整数（不是对象）", async () => {
		await withActServer({ issues: [issue] }, async (srv) => {
			const r = await callTool("onedev_plan", {
				action: "worklog",
				worklogAction: "estimate",
				ref: REF,
				minutes: 120,
			});
			expect(srv.estimatePosts).toHaveLength(1);
			expect(srv.estimatePosts[0].raw).toBe("120");
			expect(r.minutes).toBe(120);
		});
	});

	it("estimate 允许 0（清空），负数/小数在零请求下 VALIDATION", async () => {
		await withActServer({ issues: [issue] }, async (srv) => {
			const ok = await callTool("onedev_plan", {
				action: "worklog",
				worklogAction: "estimate",
				ref: REF,
				minutes: 0,
			});
			expect(ok.minutes).toBe(0);
			expect(srv.estimatePosts[0].raw).toBe("0");
			srv.reset();
			for (const bad of [-5, 1.5]) {
				const r = await callTool("onedev_plan", {
					action: "worklog",
					worklogAction: "estimate",
					ref: REF,
					minutes: bad,
				});
				expect(r.code, `minutes=${bad}`).toBe("VALIDATION");
			}
			expect(srv.estimatePosts).toHaveLength(0);
		});
	});

	it("log 发扁平 FK 体 {issueId,userId,minutes,note}（键集合恰好四个）", async () => {
		await withActServer({ issues: [issue] }, async (srv) => {
			const r = await callTool("onedev_plan", {
				action: "worklog",
				worklogAction: "log",
				ref: REF,
				minutes: 90,
				note: "施工 90 分钟",
			});
			expect(srv.workPosts).toHaveLength(1);
			const body = srv.workPosts[0];
			expect(Object.keys(body).sort()).toEqual(["issueId", "minutes", "note", "userId"]);
			expect(body.issueId).toBe(ISSUE_ID);
			expect(body.userId).toBe(1);
			expect(body.minutes).toBe(90);
			expect(body.note).toBe("施工 90 分钟");
			expect((r.work as Record<string, unknown>).minutes).toBe(90);
		});
	});

	it("list 读流水并汇总分钟数", async () => {
		await withActServer(
			{
				issues: [issue],
				issueWorks: {
					[ISSUE_ID]: [
						{
							id: 1,
							issueId: ISSUE_ID,
							userId: 1,
							minutes: 30,
							note: "a",
							date: "2026-10-26T01:00:00Z",
						},
						{
							id: 2,
							issueId: ISSUE_ID,
							userId: 2,
							minutes: 45,
							note: null,
							date: "2026-10-26T02:00:00Z",
						},
					],
				},
			},
			async () => {
				const r = await callTool("onedev_plan", {
					action: "worklog",
					worklogAction: "list",
					ref: REF,
				});
				expect(r.totalCount).toBe(2);
				expect(r.totalMinutes).toBe(75);
				expect((r.works as { id: number }[]).map((w) => w.id)).toEqual([1, 2]);
			}
		);
	});
});

describe("#65 能力缺口与权限必须可辨（不是一句「失败」）", () => {
	it("406（无订阅）⇒ {ok:false, diagnosis:'unavailable', missing:['subscription']}，不是错误信封", async () => {
		await withActServer({ issues: [issue], workStatus: 406 }, async () => {
			const r = await callTool("onedev_plan", {
				action: "worklog",
				worklogAction: "log",
				ref: REF,
				minutes: 15,
			});
			expect(r.ok).toBe(false);
			expect(r.diagnosis).toBe("unavailable");
			expect(r.httpStatus).toBe(406);
			expect(r.missing).toEqual(["subscription"]);
			expect(r.status).toBeUndefined();
			expect(String(r.hint).length).toBeGreaterThan(0);
		});
	});

	it("406（项目未开时间跟踪）⇒ missing == ['project-time-tracking']（按服务端原话识别，不臆造）", async () => {
		await withActServer(
			{
				issues: [issue],
				workStatus: 406,
				workStatusMessage: "Time tracking needs to be enabled for the project",
			},
			async () => {
				const r = await callTool("onedev_plan", {
					action: "worklog",
					worklogAction: "log",
					ref: REF,
					minutes: 15,
				});
				expect(r.diagnosis).toBe("unavailable");
				expect(r.missing).toEqual(["project-time-tracking"]);
			}
		);
	});

	it("403（真无权限）仍然是错误信封且 code:'AUTH'（不与能力缺口合并）", async () => {
		await withActServer({ issues: [issue], workStatus: 403 }, async () => {
			const r = await callTool("onedev_plan", {
				action: "worklog",
				worklogAction: "log",
				ref: REF,
				minutes: 15,
			});
			expect(r.status).toBe("error");
			expect(r.code).toBe("AUTH");
			expect(r.diagnosis).toBeUndefined();
		});
	});
});
