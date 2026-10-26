/**
 * 守卫：`update({targetState})` / `claim({start:true})` 的**状态流转面**（pi-onedev#156）。
 *
 * ---------------------------------------------------------------------------
 * 为什么每条轴都钉在「HTTP 事实」上，而不是返回值上
 * ---------------------------------------------------------------------------
 * 本票的九个失效形态里有七个是**静默**的，返回值的形状一概抓不到：
 *   - 别名没解析 ⇒ 请求体里是 `inProgress`（服务端 406，看起来像"实例不支持"）；
 *   - 幂等被删 ⇒ 仍是 200 + `noop:true`？不，会多一次 POST（只有数请求数才看得见）；
 *   - closed 守卫被删 ⇒ update 成了第二个关单入口（Map Guard 可被绕过，返回值照样 ok）；
 *   - comment 孤立被吞 ⇒ 调用方以为"评论写了、状态也动了"；
 *   - 回读校验没了 ⇒ 自动流转抢了方向盘也没人告警。
 * 因此判据落在三处**不可伪造**的事实上：mock 收到的请求体（`srv.transitions[].body`）、
 * 请求日志（`srv.requests`）、以及**工具输出的 JSON**。
 *
 * 每个"删掉机制就会变"的轴都配了变异反证（注释里写明变异形态与期望的"变红方式"）：
 *   T2 别名改成直传 ⇒ body.state 变成 `inProgress`；T3 删幂等 ⇒ POST 次数 0→1；
 *   T4/T5 删零 HTTP 校验 ⇒ `requests` 不再为空；T6 候选掺回 stock ⇒ 列表不再精确相等。
 *
 * 配置面用**临时配置文件**（`PI_ONEDEV_CONFIG_FILE`）注入，绝不吃宿主
 * `~/.config/pi-onedev/config.json`：否则"别名解析"这条轴在本机可能只因真配置里恰好写了
 * `inProgress` 而假绿，在 CI 上却红——那是环境依赖，不是判据。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
	type FakeIssue,
	type FakeIssueServer,
	type FakeIssueServerOptions,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#10`;
const ISSUE_ID = 1001;

interface ToolDef {
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

/** 工具注册面（本票只碰 issue + act 两个）。 */
function loadTool(name: "onedev_issue" | "onedev_act"): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => (d as unknown as { name: string }).name === name) as
		| ToolDef
		| undefined;
	if (!def) throw new Error(`${name} not registered`);
	return def;
}

/** 别名 + 多终态实例（与 ticket §2 的配置样例同形）。 */
const CONFIG = {
	defaultAccount: "fixture",
	accounts: { fixture: { server: "http://127.0.0.1:1", token: "fixture-token-0123456789" } },
	closedStates: ["Closed", "Discarded"],
	reopenState: "Open",
	states: { inProgress: "In Progress", inReview: "In Review" },
};

/** T6 的精确候选集：别名表取值（配置次序）→ closedStates → reopenState。 */
const CANDIDATES = ["In Progress", "In Review", "Closed", "Discarded", "Open"];

const tempDirs: string[] = [];
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function writeConfigFile(cfg: unknown): string {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-onedev-state-target-"));
	tempDirs.push(dir);
	const file = path.join(dir, "config.json");
	writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
	return file;
}

interface Env {
	issue: ToolDef;
	act: ToolDef;
	srv: FakeIssueServer;
}

async function withWorld(
	opts: ({ autoTransitionTo?: string } & Partial<FakeIssueServerOptions>) & { issues: FakeIssue[] },
	fn: (env: Env) => Promise<void>,
	cfg: unknown = CONFIG
): Promise<void> {
	const srv = await startFakeIssueServer({ ...opts });
	const file = writeConfigFile(cfg);
	const saved = {
		server: process.env.PI_ONEDEV_SERVER,
		token: process.env.PI_ONEDEV_TOKEN,
		cfg: process.env.PI_ONEDEV_CONFIG_FILE,
	};
	process.env.PI_ONEDEV_SERVER = srv.base;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	process.env.PI_ONEDEV_CONFIG_FILE = file;
	try {
		await fn({ issue: loadTool("onedev_issue"), act: loadTool("onedev_act"), srv });
	} finally {
		await srv.stop();
		for (const [key, value] of [
			["PI_ONEDEV_SERVER", saved.server],
			["PI_ONEDEV_TOKEN", saved.token],
			["PI_ONEDEV_CONFIG_FILE", saved.cfg],
		] as const) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
	}
}

/** 一条普通工单（number 10 ↔ internal id 1001）。 */
function oneIssue(state = "Open"): FakeIssue[] {
	return [{ id: ISSUE_ID, number: 10, title: "ticket", state, projectPath: PROJECT }];
}

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** 只算 state-transitions POST（本票所有"次数"断言都打在这上面）。 */
function transitionCount(srv: FakeIssueServer): number {
	return srv.transitions.length;
}

// ---------------------------------------------------------------------------
// T1 / T2：真名与别名都落到 wire 的 `state` 字段
// ---------------------------------------------------------------------------

describe("guard: update targetState 真名/别名（#156 T1/T2）", () => {
	it("T1 · 真名 ⇒ POST 一次 + 回读一致（stateVerified:true 且无 stateWarning）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "In Progress" });
			expect(transitionCount(srv)).toBe(1);
			expect(srv.transitions[0].body).toEqual({ state: "In Progress", fields: {} });
			expect(payload.state).toBe("In Progress");
			expect(payload.readbackState).toBe("In Progress");
			expect(payload.stateVerified).toBe(true);
			expect(payload.stateWarning).toBeUndefined();
			expect(srv.issues[0].state).toBe("In Progress");
		});
	});

	it("T2 · 别名 ⇒ wire body 的 state 字段**精确等于真名**（不是断言返回值）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "inProgress" });
			expect(transitionCount(srv)).toBe(1);
			// 变异「别名解析改成直传」⇒ 这里是 "inProgress" ⇒ 红。
			expect(srv.transitions[0].body.state).toBe("In Progress");
			expect(payload.updated).toEqual(["state"]);
		});
	});

	it("T2 · 未命中别名 ⇒ 原样透传（真名不被改写）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			await call(issue, { action: "update", ref: REF, targetState: "Blocked" });
			expect(srv.transitions[0].body.state).toBe("Blocked");
		});
	});
});

// ---------------------------------------------------------------------------
// T3：幂等 —— 次数断言是唯一能咬住"删掉幂等"的判据
// ---------------------------------------------------------------------------

describe("guard: update targetState 幂等（#156 T3）", () => {
	it("T3 · 已是目标态 ⇒ POST 次数 == 0、noop:true、comment 不写", async () => {
		await withWorld({ issues: oneIssue("In Progress") }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: REF,
				targetState: "inProgress",
				comment: "开始施工",
			});
			// 变异「删幂等」⇒ 次数 0→1 ⇒ 红。
			expect(transitionCount(srv)).toBe(0);
			expect(payload.noop).toBe(true);
			expect(payload.state).toBe("In Progress");
			expect(payload.updated).toEqual(["state"]);
			expect(payload.stateWarning).toBeUndefined();
		});
	});

	it("T3 · 大小写/空白变体同样命中幂等（不是字面量比较）", async () => {
		await withWorld({ issues: oneIssue("In Progress") }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: REF,
				targetState: "  IN PROGRESS ",
			});
			expect(transitionCount(srv)).toBe(0);
			expect(payload.noop).toBe(true);
		});
	});
});

// ---------------------------------------------------------------------------
// T4 / T5：零 HTTP 校验（约束 1 / 约束 2）——`requests` 必须为空
// ---------------------------------------------------------------------------

describe("guard: 零 HTTP 校验（#156 T4/T5）", () => {
	it("T4 · targetState 指向 closedStates ⇒ VALIDATION + 零请求 + hint 指路 close", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "Closed" });
			// 变异「删约束 1」⇒ update 变成第二个关单入口：POST 出现、Map Guard 可被绕过。
			expect(srv.requests).toEqual([]);
			expect(payload.status).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.hint)).toContain('action:"close"');
			expect(String(payload.hint)).toContain("Closed、Discarded");
		});
	});

	it("T4 · 别名映射到终态 ⇒ 同样零请求被拦（守卫在别名之后）", async () => {
		const cfg = { ...CONFIG, states: { ...CONFIG.states, done: "Closed" } };
		await withWorld(
			{ issues: oneIssue() },
			async ({ issue, srv }) => {
				const payload = await call(issue, { action: "update", ref: REF, targetState: "done" });
				expect(srv.requests).toEqual([]);
				expect(payload.code).toBe("VALIDATION");
			},
			cfg
		);
	});

	it("T5 · 孤立 comment ⇒ VALIDATION + 零请求（静默吞掉 = 假装评论写了）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: REF, comment: "只是一句评论" });
			expect(srv.requests).toEqual([]);
			expect(payload.status).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("comment");
		});
	});

	it("T5b · comment 即使带上 title 也必须有 targetState（update 没有独立评论通道）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: REF,
				title: "新标题",
				comment: "随手一评",
			});
			expect(srv.requests).toEqual([]);
			expect(payload.code).toBe("VALIDATION");
		});
	});
});

// ---------------------------------------------------------------------------
// T6：406 候选集精确相等（约束 5）
// ---------------------------------------------------------------------------

describe("guard: 406 候选集（#156 T6）", () => {
	const FAILURE = {
		status: 406,
		body: "No applicable manual transition spec found for current user (issue: demo/proj#10, from state: Open, to state: Nope)",
	};

	it("T6 · update ⇒ candidates **精确相等**（列表逐项、顺序一致），且不含 stock 四态", async () => {
		await withWorld({ issues: oneIssue(), transitionFailure: FAILURE }, async ({ issue }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "Nope" });
			expect(payload.code).toBe("STATE_TRANSITION");
			const hint = String(payload.hint);
			// 精确相等（endsWith 逐字；不是 contains）——掺回 stock 或换顺序都会红。
			expect(hint.endsWith(`候选状态名：${CANDIDATES.join("、")}`)).toBe(true);
			expect(hint).not.toContain("Released");
			expect(hint).not.toContain("Discarded、Open、");
		});
	});

	it("T6 · close 也走同一份候选集（解析器只有一处）", async () => {
		await withWorld({ issues: oneIssue(), transitionFailure: FAILURE }, async ({ issue }) => {
			const payload = await call(issue, { action: "close", refs: [REF] });
			const results = payload.results as Record<string, unknown>[];
			const message = String(results[0].message);
			expect(results[0].code).toBe("STATE_TRANSITION");
			expect(message).toContain(`候选状态名：${CANDIDATES.join("、")}`);
			expect(message).not.toContain("Released");
		});
	});
});

// ---------------------------------------------------------------------------
// T7：回读不一致必须告警（约束 4）
// ---------------------------------------------------------------------------

describe("guard: 流转后回读（#156 T7）", () => {
	it("T7 · 回读到别的 state ⇒ stateWarning 存在，且点名两个状态", async () => {
		await withWorld({ issues: oneIssue(), autoTransitionTo: "In Review" }, async ({ issue }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "In Progress" });
			expect(payload.state).toBe("In Progress"); // 目标态（既有契约）
			expect(payload.readbackState).toBe("In Review"); // 事实
			expect(payload.stateVerified).toBe(true);
			expect(String(payload.stateWarning)).toContain("In Review");
			expect(String(payload.stateWarning)).toContain("In Progress");
		});
	});

	it("T7 · 回读一致 ⇒ **没有**告警（负控：证明告警不是恒开）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue }) => {
			const payload = await call(issue, { action: "update", ref: REF, targetState: "In Review" });
			expect(payload.stateWarning).toBeUndefined();
			expect(payload.readbackState).toBe("In Review");
		});
	});
});

// ---------------------------------------------------------------------------
// T8：Map Guard 不被 update 触发（关单唯一入口的结构性证明）
// ---------------------------------------------------------------------------

/** 一张已关闭的地图（id 1）+ 一个开放子票（id 2，spec 1 子边）。 */
function mapWorld(): FakeIssue[] {
	return [
		{
			id: 1,
			number: 1,
			title: "地图（标题里没有 wayfinder 字样，身份全在字段里）",
			state: "Closed",
			projectPath: PROJECT,
			fieldValues: { Type: ["wayfinder", "map"] },
		},
		{ id: 2, number: 2, title: "子票", state: "Open", projectPath: PROJECT },
	];
}
const MAP_LINKS = [{ id: 100, sourceId: 1, targetId: 2, specId: 1 }];

describe("guard: Map Guard 只有 close 会触发（#156 T8）", () => {
	it("T8 · 对地图 update{targetState} ⇒ 不触发复活，且不走守护的遍历面", async () => {
		await withWorld({ issues: mapWorld(), links: MAP_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#1`,
				targetState: "In Review",
			});
			// 只有一次流转（本次目标），没有任何"被复活成 Open"的第二次写入。
			expect(transitionCount(srv)).toBe(1);
			expect(srv.transitions[0].body.state).toBe("In Review");
			expect(srv.transitions.filter((t) => t.body.state === "Open")).toEqual([]);
			expect(payload.hint).toBeUndefined();
			// 严格区分两种探针（#156 追加 T10 之后，update 确实会发**一次** links GET）：
			//   · 派生告警只查**本票**一次；
			//   · Map Guard 的遍历是「闭包子票的 links + 父票候选字段」，两者在这里必须都是 0。
			// 变异「把守护接进 update」⇒ links 次数变 2（多一次本票）或出现子票/字段探针 ⇒ 红。
			expect(srv.requests.filter((r) => r.path.endsWith("/links")).map((r) => r.path)).toEqual([
				"/~api/issues/1/links",
			]);
			expect(srv.requests.filter((r) => r.path === "/~api/issues/2/links")).toEqual([]);
			expect(srv.requests.filter((r) => r.path.endsWith("/fields"))).toEqual([]);
		});
	});

	it("T8 · close 子票仍触发复活（证明上一条不是把守护整体关掉）", async () => {
		await withWorld({ issues: mapWorld(), links: MAP_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "close", refs: [`${PROJECT}#2`] });
			expect(payload.failed).toBe(0);
			expect(String(payload.hint)).toContain("[Map Guard]");
			expect(srv.transitions).toContainEqual({ id: 1, body: { state: "Open", fields: {} } });
			expect(srv.issues.find((i) => i.id === 1)?.state).toBe("Open");
		});
	});
});

// ---------------------------------------------------------------------------
// T9：claim start —— 失败必须分离
// ---------------------------------------------------------------------------

describe("guard: claim start（#156 T9）", () => {
	it("T9 · 认领成功 + 流转成功 ⇒ claimed:true 且 state 为别名解析后的真名", async () => {
		await withWorld({ issues: oneIssue(), fieldSpecs: { Assignees: {} } }, async ({ act, srv }) => {
			const payload = await call(act, { action: "claim", ref: REF, start: true });
			expect(payload.claimed).toBe(true);
			expect(payload.state).toBe("In Progress");
			expect(payload.stateWarning).toBeUndefined();
			expect(srv.transitions).toHaveLength(1);
			expect(srv.transitions[0].body.state).toBe("In Progress");
		});
	});

	it("T9 · 认领成功但流转失败 ⇒ **claimed:true** + stateWarning（不把整个 claim 判失败）", async () => {
		const failure = {
			status: 406,
			body: "No applicable manual transition spec found for current user (issue: demo/proj#10, from state: Open, to state: In Progress)",
		};
		await withWorld(
			{ issues: oneIssue(), fieldSpecs: { Assignees: {} }, transitionFailure: failure },
			async ({ act, srv }) => {
				const payload = await call(act, { action: "claim", ref: REF, start: true });
				// 票已经归你了：假装没认领就是撒谎。
				expect(payload.claimed).toBe(true);
				expect(payload.reason).toBe("assigned");
				expect(String(payload.stateWarning)).toContain("认领成功");
				expect(String(payload.stateWarning)).toContain("In Progress");
				// 认领写入真的发生了（不是"啥也没做也算成功"）。
				expect(srv.fieldValuesOf(ISSUE_ID).Assignees).toEqual(["fixture-user"]);
			}
		);
	});

	it("T9 · 未配置 states.inProgress ⇒ 零 HTTP VALIDATION（不回落硬编码名）", async () => {
		const cfg = { ...CONFIG, states: { inReview: "In Review" } };
		await withWorld(
			{ issues: oneIssue(), fieldSpecs: { Assignees: {} } },
			async ({ act, srv }) => {
				const payload = await call(act, { action: "claim", ref: REF, start: true });
				expect(srv.requests).toEqual([]);
				expect(payload.code).toBe("VALIDATION");
				expect(String(payload.message)).toContain("states.inProgress");
			},
			cfg
		);
	});

	it("T9 · start 只用于 claim（其它 action 同传 ⇒ 零 HTTP VALIDATION）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ act, srv }) => {
			const payload = await call(act, { action: "link", ref: REF, start: true });
			expect(srv.requests).toEqual([]);
			expect(payload.code).toBe("VALIDATION");
		});
	});
});

// ---------------------------------------------------------------------------
// 票面 §1 的动因：一调即可「改字段 + 切状态 + 留痕」
// ---------------------------------------------------------------------------

describe("guard: 字段 + 状态 + 留痕一次调用（#156 §1）", () => {
	it("三方写入都落到各自的端点，updated 如实列出，comment 随**流转**投递", async () => {
		await withWorld(
			{
				issues: oneIssue(),
				fieldSpecs: { Priority: { choices: ["Major", "Minor"] } },
			},
			async ({ issue, srv }) => {
				const payload = await call(issue, {
					action: "update",
					ref: REF,
					fields: { Priority: "Major" },
					targetState: "inReview",
					comment: "请审阅",
				});
				expect(payload.updated).toEqual(["fields", "state"]);
				expect(srv.fieldPosts).toHaveLength(1);
				expect(srv.fieldPosts[0].body).toEqual({ Priority: "Major" });
				expect(srv.transitions).toHaveLength(1);
				expect(srv.transitions[0].body).toEqual({
					state: "In Review",
					fields: {},
					comment: "请审阅",
				});
				expect(payload.state).toBe("In Review");
			}
		);
	});
});

// ---------------------------------------------------------------------------
// T10：父票派生告警（#156 追加 · 工单评论 6102）
//
// 实例已把父子流转改成「父票状态完全由子票派生」（#158）⇒ 对有子票的票手工设
// targetState 几乎注定被覆盖。判据纪律：
//   - 有子票 ⇒ `derivationWarning` **存在**且文案含派生语义；
//   - 无子票 ⇒ 该键**不存在**（`in` 判定，不是「值是空的」）——否则"一律返告警"也能过；
//   - 方向性：spec 1 边里本票是 **target** ⇒ 它是子票，不告警；spec 2(Related) 边不算子票；
//   - 降级：links 查询失败 ⇒ 不告警也不失败，流转照常成功；
//   - 请求预算：带 targetState ⇒ links GET 恰好 1 次；不带 ⇒ 0 次。
// ---------------------------------------------------------------------------

/** 父票 id 1（number 1）+ 两个子票（spec 1：source=父侧）。 */
function parentWorld(): FakeIssue[] {
	return [
		{ id: 1, number: 1, title: "父票", state: "Open", projectPath: PROJECT },
		{ id: 2, number: 2, title: "子票 A", state: "Open", projectPath: PROJECT },
		{ id: 3, number: 3, title: "子票 B", state: "Open", projectPath: PROJECT },
	];
}
const SUB_LINKS = [
	{ id: 200, sourceId: 1, targetId: 2, specId: 1 },
	{ id: 201, sourceId: 1, targetId: 3, specId: 1 },
];

/** links 端点的请求数（请求预算的判据）。 */
function linksRequests(srv: FakeIssueServer) {
	return srv.requests.filter((r) => r.path.endsWith("/links"));
}

/**
 * **本票之外**的 `GET /issues/{id}` 请求：父票 web 引用解析的**唯一探针**。
 *
 * 为何要排除本票自身：`transitionIssue` 的回读校验本来就发一次 `GET /issues/{本票 id}`，
 * 把它算进预算会让“有父票 = 2”变成 3，也会让“无父票 = 1”的红/绿取决于回读实现细节。
 * 同时刻意排除 `/issues`（列表，`resolveIssue` 正常路径）与 `/issues/{id}/links|fields`。
 */
function foreignIssueGets(srv: FakeIssueServer, selfId: number) {
	return srv.requests.filter(
		(r) =>
			r.method === "GET" &&
			/^\/~api\/issues\/\d+$/.test(r.path) &&
			r.path !== `/~api/issues/${selfId}`
	);
}

/**
 * 关系告警的请求预算 = links + **父票** GET（不含本票自身回读）。
 * 三档：不带 `targetState` ⇒ 0；带且无父票 ⇒ 1；带且有父票 ⇒ 2。
 */
function warningBudget(srv: FakeIssueServer, selfId: number): number {
	return linksRequests(srv).length + foreignIssueGets(srv, selfId).length;
}

describe("guard: 父票派生告警（#156 T10）", () => {
	it("T10 · 有子票 ⇒ derivationWarning 存在且文案点明「由子票派生 / 可能被覆盖 / 下次重新派生」", async () => {
		await withWorld({ issues: parentWorld(), links: SUB_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#1`,
				targetState: "In Progress",
			});
			expect("derivationWarning" in payload).toBe(true);
			const warning = String(payload.derivationWarning);
			expect(warning).toContain("由子票派生");
			expect(warning).toContain("可能被覆盖");
			expect(warning).toContain("重新派生");
			// 变异「删掉子票检查」⇒ 这条断言直接红（warning 消失）。
			expect(linksRequests(srv)).toHaveLength(1);
			// 流转本身照常完成（告警不阻断）
			expect(payload.state).toBe("In Progress");
		});
	});

	it("T10 · 无子票 ⇒ 该键**不存在**（精确键存在性；否则「一律返告警」也能蒙过）", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: REF,
				targetState: "In Progress",
			});
			expect("derivationWarning" in payload).toBe(false);
			expect(linksRequests(srv)).toHaveLength(1); // 查了，但没子票
			expect(payload.state).toBe("In Progress");
		});
	});

	it("T10 · 请求预算：不带 targetState 的 update ⇒ links 请求 0 次、无状态流转", async () => {
		await withWorld({ issues: parentWorld(), links: SUB_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: `${PROJECT}#1`, title: "改名" });
			expect(linksRequests(srv)).toEqual([]);
			expect(srv.transitions).toEqual([]);
			expect("derivationWarning" in payload).toBe(false);
		});
	});

	it("T10 · 方向性负控：spec 1 边里本票是 target（它是子票）⇒ 不告警", async () => {
		await withWorld({ issues: parentWorld(), links: SUB_LINKS }, async ({ issue }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#2`,
				targetState: "In Progress",
			});
			expect("derivationWarning" in payload).toBe(false);
		});
	});

	it("T10 · Related(spec 2) 边不是子票 ⇒ 不告警（判据只看 SPEC_SUB_ISSUES）", async () => {
		await withWorld(
			{ issues: parentWorld(), links: [{ id: 300, sourceId: 1, targetId: 2, specId: 2 }] },
			async ({ issue }) => {
				const payload = await call(issue, {
					action: "update",
					ref: `${PROJECT}#1`,
					targetState: "In Progress",
				});
				expect("derivationWarning" in payload).toBe(false);
			}
		);
	});

	it("T10 · 声明式非覆盖（Q5）：claim({start:true}) 不做派生检查 ⇒ 无该键、无 links 探针", async () => {
		await withWorld(
			{ issues: parentWorld(), links: SUB_LINKS, fieldSpecs: { Assignees: {} } },
			async ({ act, srv }) => {
				const payload = await call(act, { action: "claim", ref: `${PROJECT}#1`, start: true });
				expect(payload.claimed).toBe(true);
				// 本票的契约只覆盖 update.targetState；这条断言把「claim 不做派生检查」钉成
				// 机器可判的事实，而不是一句散文声明（将来若给 claim 也加，这条会红并逼你改票）。
				expect("derivationWarning" in payload).toBe(false);
				expect(linksRequests(srv)).toEqual([]);
			}
		);
	});

	it("T10 · links 查询失败 ⇒ 不告警也**不失败**（提示不是守卫），流转照常返回", async () => {
		await withWorld(
			{ issues: parentWorld(), links: SUB_LINKS, failLinks: true },
			async ({ issue, srv }) => {
				const payload = await call(issue, {
					action: "update",
					ref: `${PROJECT}#1`,
					targetState: "In Progress",
				});
				expect(payload.status).toBeUndefined(); // 不是错误信封
				expect("derivationWarning" in payload).toBe(false);
				expect(payload.state).toBe("In Progress");
				expect(srv.transitions).toHaveLength(1);
			}
		);
	});
});

// ---------------------------------------------------------------------------
// T11：**反方向**连带告警 `parentWarning`（#156 追加 · 实战踩坑：在子票上推进状态，
// 父票被连带推走，当事人完全不会意识到自己动了父票）
//
// 判据纪律（与 T10 同构，不另起一套）：
//   - 有父票 ⇒ `parentWarning` **存在**且文案**点名父票的 web 引用**（`path#number`，取自
//     额外 1 次 `GET /issues/{id}`）。`internal id 1767` 对人不可读、对 agent 等于“请再发一次
//     请求去翻译”（`#156` 评论 6117）⇒ **不可接受**，故这里同时断言 internal id 形态**不出现**；
//   - 无父票 ⇒ 该键**不存在**（`in` 判定）—— 否则“一律返告警”也能过；
//   - 降级：links 失败 ⇒ 两个键都不存在且流转照常返回；**父票 GET 失败/编号不可用** ⇒ 退回
//     `internal id` 形态 + 声明降级，同样不失败（提示不是守卫）；
//   - 请求预算（三种情况**各一条断言**）：不带 `targetState` ⇒ **0**；带且**无父票**（含有子票
//     的父票）⇒ **1**（仅 links）；带且**有父票** ⇒ **2**（links + 父票 GET）。
// ---------------------------------------------------------------------------

/**
 * 有父票的**叶子票**：父票 internal id 501 ↔ number 7，子票 internal id 502 ↔ number 8。
 * id 与 number **刻意取不同值**：只有这样才能判出“文案里点名的是父票的 web 引用，而不是
 * 本票的 number / 父票的 internal id”。
 */
function leafWorld(): FakeIssue[] {
	return [
		{ id: 501, number: 7, title: "活地图", state: "Open", projectPath: PROJECT },
		{ id: 502, number: 8, title: "叶子票", state: "Open", projectPath: PROJECT },
	];
}
/** spec 1 边：source = 父侧(501)、target = 子侧(502)。 */
const PARENT_LINK = [{ id: 900, sourceId: 501, targetId: 502, specId: 1 }];

/** 中间层：601 → 602 → 603（602 既有父又有子）。 */
function middleWorld(): FakeIssue[] {
	return [
		{ id: 601, number: 21, title: "顶图", state: "Open", projectPath: PROJECT },
		{ id: 602, number: 22, title: "中间票", state: "Open", projectPath: PROJECT },
		{ id: 603, number: 23, title: "底层票", state: "Open", projectPath: PROJECT },
	];
}
const CHAIN_LINKS = [
	{ id: 910, sourceId: 601, targetId: 602, specId: 1 },
	{ id: 911, sourceId: 602, targetId: 603, specId: 1 },
];

describe("guard: 子票状态推进的父票连带告警（#156 T11）", () => {
	it("T11 · 有父票 ⇒ parentWarning 存在且点名父票 **web 引用**（`demo/proj#7`，不是 internal id）", async () => {
		await withWorld({ issues: leafWorld(), links: PARENT_LINK }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#8`,
				targetState: "In Progress",
			});
			// 变异「删掉父票方向检查」⇒ 键消失 ⇒ 这条直接红。
			expect("parentWarning" in payload).toBe(true);
			const warning = String(payload.parentWarning);
			// 点名父票：`demo/proj#7`（父票 number 7）。变异「不为父票补 GET」⇒ 退回 internal id ⇒ 红。
			expect(warning).toContain("demo/proj#7");
			// 变异「父票 id 取 targetId」⇒ 点名的是子票（#8）⇒ 红。
			expect(warning).not.toContain("#8");
			// `#156` 评论 6117 裁定：internal id 形态不可接受，且解析成功时**不得**声称降级。
			expect(warning).not.toContain("internal id");
			expect(warning).not.toContain("解析失败");
			// 文案必须说清"被牵动的是父票 + 派生规则会把父票推走"
			expect(warning).toContain("父票");
			expect(warning).toContain("由子票派生");
			// 本票是子票，不是父票 ⇒ 派生告警不该出现（方向性两向互斥）
			expect("derivationWarning" in payload).toBe(false);
			// 告警不阻断流转
			expect(payload.state).toBe("In Progress");
			expect(srv.transitions).toHaveLength(1);
			// 请求预算（有父票 = 2）：links 一次（两向共用）+ 父票 GET 一次（取 number）。
			expect(linksRequests(srv)).toHaveLength(1);
			expect(foreignIssueGets(srv, 502).map((r) => r.path)).toEqual(["/~api/issues/501"]);
			expect(warningBudget(srv, 502)).toBe(2);
		});
	});

	it("T11 · 独立票（无父无子）⇒ parentWarning 与 derivationWarning **两个键都不存在**", async () => {
		await withWorld({ issues: oneIssue() }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: REF,
				targetState: "In Progress",
			});
			expect("parentWarning" in payload).toBe(false);
			expect("derivationWarning" in payload).toBe(false);
			// 查过一次 links，但没有任何关系边 ⇒ 无父票 ⇒ **不**发父票 GET（预算 1）。
			expect(linksRequests(srv)).toHaveLength(1);
			expect(foreignIssueGets(srv, ISSUE_ID)).toEqual([]);
			expect(warningBudget(srv, ISSUE_ID)).toBe(1);
			expect(payload.state).toBe("In Progress");
		});
	});

	it("T11 · 不带 targetState ⇒ 关系告警一只请求都不发（预算 0）", async () => {
		await withWorld({ issues: leafWorld(), links: PARENT_LINK }, async ({ issue, srv }) => {
			const payload = await call(issue, { action: "update", ref: `${PROJECT}#8`, title: "改标题" });
			expect(payload.ok).toBe(true);
			expect("parentWarning" in payload).toBe(false);
			expect("derivationWarning" in payload).toBe(false);
			// 变异「把关系告警挪出 targetState 分支」⇒ links 次数 0→1 ⇒ 红。
			expect(linksRequests(srv)).toEqual([]);
			expect(foreignIssueGets(srv, 502)).toEqual([]);
			expect(warningBudget(srv, 502)).toBe(0);
		});
	});

	it("T11 · links 查询失败 ⇒ 两个键都不存在**且流转照常成功**（提示不是守卫）", async () => {
		await withWorld(
			{ issues: leafWorld(), links: PARENT_LINK, failLinks: true },
			async ({ issue, srv }) => {
				const payload = await call(issue, {
					action: "update",
					ref: `${PROJECT}#8`,
					targetState: "In Progress",
				});
				expect(payload.status).toBeUndefined(); // 不是错误信封
				expect("parentWarning" in payload).toBe(false);
				expect("derivationWarning" in payload).toBe(false);
				expect(payload.state).toBe("In Progress");
				expect(srv.transitions).toHaveLength(1);
			}
		);
	});

	it("T11 · 父票 GET 失败 ⇒ 退回 internal id 形态 + 声明降级，**流转照常成功**（提示不是守卫）", async () => {
		await withWorld(
			{ issues: leafWorld(), links: PARENT_LINK, failIssueGetIds: [501] },
			async ({ issue, srv }) => {
				const payload = await call(issue, {
					action: "update",
					ref: `${PROJECT}#8`,
					targetState: "In Progress",
				});
				expect(payload.status).toBeUndefined(); // 降级，不是错误信封
				expect("parentWarning" in payload).toBe(true);
				const warning = String(payload.parentWarning);
				// 退回 internal id 形态，且必须**显式声明**解析失败（静默退化成 internal id 是撒谎）。
				expect(warning).toContain("internal id 501");
				expect(warning).toContain("解析失败");
				// 垃圾引用一律不许出现。
				for (const junk of ["#undefined", "#null", "#NaN"]) expect(warning).not.toContain(junk);
				expect(payload.state).toBe("In Progress");
				expect(srv.transitions).toHaveLength(1);
				// 预算不因降级而变：仍然 attempts 了那一次父票 GET。
				expect(warningBudget(srv, 502)).toBe(2);
			}
		);
	});

	it("T11 · 父票 wire 里 number 不可用（缺失 / null）⇒ 退回 internal id，**不得**输出 `#undefined` / `#null`", async () => {
		// 两种真实形态分属不同数据分支：字段缺失（undefined） vs 服务端给 null（权限裁剪）。
		const variants: Partial<FakeIssueServerOptions>[] = [
			{ omitIssueNumberIds: [501] },
			{ nullIssueNumberIds: [501] },
		];
		for (const variant of variants) {
			await withWorld(
				{ issues: leafWorld(), links: PARENT_LINK, ...variant },
				async ({ issue }) => {
					const payload = await call(issue, {
						action: "update",
						ref: `${PROJECT}#8`,
						targetState: "In Progress",
					});
					const warning = String(payload.parentWarning);
					expect(warning).toContain("internal id 501");
					expect(warning).toContain("解析失败");
					for (const junk of ["#undefined", "#null", "#NaN"]) expect(warning).not.toContain(junk);
					expect(payload.state).toBe("In Progress");
				}
			);
		}
	});

	it("T11 · 中间层（既有父又有子）⇒ 两个键**同时**存在，且请求预算 = links 1 + 父票 GET 1", async () => {
		await withWorld({ issues: middleWorld(), links: CHAIN_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#22`,
				targetState: "In Progress",
			});
			expect("parentWarning" in payload).toBe(true);
			expect("derivationWarning" in payload).toBe(true);
			expect(String(payload.parentWarning)).toContain("demo/proj#21");
			// 一次 links 同时服务两个方向（多打一次就是预算违规）；父票 GET 只为本票的父票发
			// （602 的父票是 601，不是子票 603）。
			expect(linksRequests(srv)).toHaveLength(1);
			expect(foreignIssueGets(srv, 602).map((r) => r.path)).toEqual(["/~api/issues/601"]);
			expect(warningBudget(srv, 602)).toBe(2);
		});
	});

	it("T11 · 方向性负控：只有子票（本票是 spec 1 的 source）⇒ 无 parentWarning、不发父票 GET", async () => {
		await withWorld({ issues: parentWorld(), links: SUB_LINKS }, async ({ issue, srv }) => {
			const payload = await call(issue, {
				action: "update",
				ref: `${PROJECT}#1`,
				targetState: "In Progress",
			});
			expect("derivationWarning" in payload).toBe(true);
			expect("parentWarning" in payload).toBe(false);
			// 有子票无父票 = 预算 1（只有 links）。变异「无条件发父票 GET」⇒ 0→N ⇒ 红。
			expect(foreignIssueGets(srv, 1)).toEqual([]);
			expect(warningBudget(srv, 1)).toBe(1);
		});
	});
});
