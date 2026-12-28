/**
 * 守卫：**工单域回并** —— `claim` / `link` / `search` 从 `onedev_act` 迁入 `onedev_issue`
 * （pi-onedev#213，判据来源 `#204` resolution `#13558` §2/§3/§4）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫要防的三个死法
 * ---------------------------------------------------------------------------
 * 1. **两条路径到同一意图**：`search` 与 `issue list` 查同一被查对象。判据不是"search 还能跑"
 *    （那对任何实现都成立），而是**同一世界下两者的返回逐字节相同**：一旦有人把第二套投影
 *    （旧的 `{count, issues}`）接回来，这条立刻红。
 * 2. **旧家静默半死**：`onedev_act` 若仍收 `claim|link|search`（哪怕只是不报错地忽略），模型就会
 *    继续用旧教法。判据 = **零上游请求 + `VALIDATION` 信封点名合法 action + hint 指路新家**；
 *    「裸字符串 / 静默 no-op / HTTP 已发出」三种回退各自都会让断言红。
 * 3. **搬家搬丢参数**：三个 action 的参数必须与今日**逐个等价**（同名、同类型、同枚举、同默认值）。
 *    判据是 schema 的 `properties` 与枚举常量逐项比对，不是"能调通就行"。
 *
 * ---------------------------------------------------------------------------
 * 判据全部穿过注册面，落在**真 schema + 真派发 + 假上游真 HTTP** 上
 * ---------------------------------------------------------------------------
 * 真 import `dist/index.js` → 真 `registerTool` → 真 `execute` → 真 fetch（业务夹具有真 UDS）。
 * `srv.requests` 是上游事实：零请求就是零请求，不靠"函数没被调用"的推断。
 */
import { describe, expect, it } from "vitest";

import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import { type FakeIssueServer, startFakeIssueServer } from "../support/fake-issue-server.js";
import { type FakeLinksServer, startFakeLinksServer } from "../support/fake-links-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#10`;
const ISSUE_ID = 1001;

interface ToolDef {
	name?: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }]; structuredContent?: unknown }>;
}

const defs: ToolDef[] = [];
(register as (api: unknown) => void)({
	on() {},
	registerTool(def: ToolDef) {
		defs.push(def);
	},
	registerCommand() {},
	async notify() {},
});

function tool(name: string): ToolDef {
	const def = defs.find((d) => d.name === name);
	if (!def) throw new Error(`${name} not registered`);
	return def;
}

/** 原始结果（要逐字节比对 text，不能先 JSON.parse 再比）。 */
async function raw(t: ToolDef, params: Record<string, unknown>): Promise<{ text: string }> {
	const res = await t.execute("t", params);
	return { text: res.content[0].text };
}

async function call(t: ToolDef, params: Record<string, unknown>): Promise<Record<string, unknown>> {
	return JSON.parse((await raw(t, params)).text) as Record<string, unknown>;
}

const props = (name: string): Record<string, unknown> =>
	(tool(name).parameters?.properties ?? {}) as Record<string, unknown>;

/** typebox `StringEnum` → `{anyOf:[{const}]}`：精确枚举常量。 */
function enumConsts(param: unknown): unknown[] {
	const anyOf = (param as { anyOf?: { const?: unknown }[] } | undefined)?.anyOf ?? [];
	return anyOf.map((o) => o.const);
}

/**
 * 迁移契约（`#13558` §3 的 issue 叶 10 槽 + `#213` 的 act 余量 9 槽）。
 *
 * 这里**手写**期望是刻意的：事实快照（golden）由 `npm run gen:golden` 重锚，它证明"今天注册了
 * 什么"；本表证明"回并后应当是什么"。两者相等才是票面 DoD，而不是让基线自己给自己判绿。
 */
const ISSUE_ACTIONS_AFTER = [
	"get",
	"create",
	"update",
	"close",
	"reopen",
	"list",
	"template",
	"claim",
	"link",
	"search",
] as const;
const ACT_ACTIONS_AFTER = [
	"pulls",
	"builds",
	"iterations",
	"projects",
	"context",
	"attachment",
	"audit",
	"worklog",
	"schema",
] as const;
const MIGRATED = ["claim", "link", "search"] as const;

/** 随着 action 一起搬的 9 个参数（旧名 → 新家的 schema 形状）。 */
const MIGRATED_PARAMS = {
	user: { type: "string" },
	start: { type: "boolean" },
	linkAction: { consts: ["add", "list", "remove"] },
	source: { type: "string" },
	target: { type: "string" },
	specId: { type: "number", default: 1 },
	linkId: { type: "number" },
	relation: { consts: ["blocked_by", "blocking"] },
	view: { consts: ["blocked_by", "blocking", "all"] },
} as const;

function oneIssue(state = "Open"): Parameters<typeof startFakeIssueServer>[0]["issues"] {
	return [{ id: ISSUE_ID, number: 10, title: "ticket", state, projectPath: PROJECT }];
}

async function withIssues<T>(
	opts: Parameters<typeof startFakeIssueServer>[0],
	fn: (srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer(opts);
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

async function withLinks<T>(fn: (srv: FakeLinksServer) => Promise<T>): Promise<T> {
	const srv = await startFakeLinksServer({
		issues: [
			{ id: 10, number: 1, title: "A", state: "Open", projectPath: "p" },
			{ id: 12, number: 3, title: "C", state: "Open", projectPath: "p" },
		],
	});
	installBusinessEnv({ server: `http://127.0.0.1:${new URL(srv.cli.server).port}` });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

// ---------------------------------------------------------------------------
// 轴 1：枚举 —— 三个 action 在新家、不在旧家
// ---------------------------------------------------------------------------

describe("轴1 · action 枚举：新家多三个、旧家少三个", () => {
	it("onedev_issue 的 action 枚举 = 10 槽（生命周期 7 + claim/link/search），顺序即契约", () => {
		expect(enumConsts(props("onedev_issue").action)).toEqual([...ISSUE_ACTIONS_AFTER]);
	});

	it("旧家退场：`onedev_act` 不在注册面（pi-onedev#214 五面拆出，硬切不留 alias）", () => {
		expect(defs.some((d) => d.name === "onedev_act")).toBe(false);
		expect(defs.some((d) => d.name === "onedev_ready")).toBe(false);
	});

	it("act 余 9 槽全部落到 5 叶：每个旧 action 名仍有一条可达路径", () => {
		// 旧 action 名 → 新叶（`#204` 24×8 表；单动作叶无 action 开关，故按"工具名"可达）。
		const LANDING = {
			pulls: "onedev_pull",
			builds: "onedev_build",
			iterations: "onedev_plan",
			projects: "onedev_plan",
			worklog: "onedev_plan",
			audit: "onedev_plan",
			attachment: "onedev_attach",
			context: "onedev_meta",
			schema: "onedev_meta",
		} as const;
		expect(Object.keys(LANDING).sort()).toEqual([...ACT_ACTIONS_AFTER].sort());
		for (const [action, toolName] of Object.entries(LANDING)) {
			expect(
				defs.some((d) => d.name === toolName),
				`${action} 的落点 ${toolName} 未注册`
			).toBe(true);
			const actionEnum = enumConsts(props(toolName).action);
			if (actionEnum.length > 0) {
				// 多动作叶（plan / meta）：旧 action 名必须仍在枚举里。
				expect(actionEnum, `${toolName} 的 action 枚举缺 ${action}`).toContain(action);
			} else {
				// 单动作叶：没有 action 开关，能力由叶工具名直呼（一个叶一条最短路径）。
				expect(props(toolName).action, `${toolName} 不该有 action 开关`).toBeUndefined();
			}
		}
	});

	it("旧 action 名不再被任何一个新叶当作 action 枚举值（硬切，不是搬家留别名）", () => {
		for (const def of defs) {
			const actionEnum = enumConsts(def.parameters?.properties?.action);
			for (const oldAction of ACT_ACTIONS_AFTER) {
				// plan / meta 的枚举里只允许出现自己的 action 名；pulls/builds/... 一个都不许在。
				const owned = new Set(["iterations", "projects", "worklog", "audit", "context", "schema"]);
				if (owned.has(oldAction)) continue;
				expect(actionEnum, `${def.name ?? "<unnamed>"} 仍收旧 action ${oldAction}`).not.toContain(
					oldAction
				);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// 轴 2：参数逐个等价（同名 / 同类型 / 同枚举 / 同默认值），且旧家不再声明它们
// ---------------------------------------------------------------------------

describe("轴2 · 参数面：搬走的参数在新家等价、在旧家消失", () => {
	it("9 个参数逐个等价（类型 / 枚举 / 默认值都是旧值）", () => {
		const issueProps = props("onedev_issue");
		for (const [name, shape] of Object.entries(MIGRATED_PARAMS)) {
			const param = issueProps[name] as Record<string, unknown> | undefined;
			expect(param, `onedev_issue 缺少搬迁参数 ${name}`).toBeDefined();
			if ("consts" in shape) expect(enumConsts(param), `${name} 枚举漂移`).toEqual(shape.consts);
			if ("type" in shape) expect(param?.type, `${name} 类型漂移`).toBe(shape.type);
			if ("default" in shape) expect(param?.default, `${name} 默认值漂移`).toBe(shape.default);
		}
	});

	it("搬迁参数只住在 `onedev_issue`：任何新叶都不得再声明它们（防第二份参数面）", () => {
		const movers = Object.keys(MIGRATED_PARAMS);
		for (const def of defs) {
			if (def.name === "onedev_issue") continue;
			const leaked = movers.filter((name) => name in (def.parameters?.properties ?? {}));
			expect(leaked, `${def.name ?? "<unnamed>"} 泄漏了搬迁参数`).toEqual([]);
		}
	});

	it("search 的 query 在新家是**同一参数**（list 也用它，语义只增注释不改名）", () => {
		const query = props("onedev_issue").query as { type?: string } | undefined;
		expect(query?.type).toBe("string");
	});
});

// ---------------------------------------------------------------------------
// 轴 3：旧名硬切后的"明确错误"从哪来（pi-onedev#214）
// ---------------------------------------------------------------------------
//
// `onedev_act` 不是"还在但拒绝"——它在注册面上**不存在**。宿主对未注册工具的调用是硬错误
// （unknown tool），所以"明确错误、不是静默 no-op"由**三处一致性**保证：
//   ① 注册面没有它（本文件轴1）；② 真相源名单没有它；③ 声明面（抽屉清单 / 文档）没有它。
// 任何一处留着，模型就会看到一个"存在但不可用"的名字 —— 那正是旧病的形态。

describe("轴3 · 旧名硬切：注册面 / 真相源 / 抽屉清单三处一致地不存在", () => {
	it("真相源 `EXPECTED_ONEDEV_TOOLS` 不含 onedev_act / onedev_ready（硬切不留 alias）", async () => {
		const surface = await import("../../dist/tool-surface.js");
		expect([...surface.EXPECTED_ONEDEV_TOOLS]).not.toContain("onedev_act");
		expect([...surface.EXPECTED_ONEDEV_TOOLS]).not.toContain("onedev_ready");
		expect([...surface.EXPECTED_ONEDEV_TOOLS]).toHaveLength(10);
	});

	it("抽屉清单（AppManifest.tools）也不含旧名（模型在抽屉里看不到它）", () => {
		const registered: unknown[] = [];
		const manifests: { tools?: string[] }[] = [];
		const bridge = {
			registerApp: (m: { tools?: string[] }) => {
				manifests.push(m);
			},
			isClaimed: () => true,
		};
		(globalThis as unknown as Record<symbol, unknown>)[Symbol.for("pi-app-drawer.v1")] = bridge;
		try {
			(register as (api: unknown) => void)({
				on() {},
				registerTool(def: unknown) {
					registered.push(def);
				},
				registerCommand() {},
				async notify() {},
			});
		} finally {
			delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("pi-app-drawer.v1")];
		}
		expect(registered.length).toBe(10);
		const tools = manifests[0]?.tools ?? [];
		expect(tools).not.toContain("onedev_act");
		expect(tools).not.toContain("onedev_ready");
		expect(tools).toHaveLength(10);
	});
});

// ---------------------------------------------------------------------------
// 轴 4：三个 action 在新家真的做成了事（不是"注册了但派发没接线"）
// ---------------------------------------------------------------------------

describe("轴4 · 新家可用：claim 写、link 写、search 读", () => {
	it("claim 认领落到 fields.Assignees 且回读是自己", async () => {
		await withIssues({ issues: oneIssue(), fieldSpecs: { Assignees: {} } }, async (srv) => {
			const payload = await call(tool("onedev_issue"), { action: "claim", ref: REF });
			expect(payload.claimed).toBe(true);
			expect(payload.reason).toBe("assigned");
			expect(srv.fieldValuesOf(ISSUE_ID).Assignees).toEqual(["fixture-user"]);
		});
	});

	it("link add 的 relation 换算成 blocker/blocked（服务端收到的 body 是判据）", async () => {
		await withLinks(async (srv) => {
			const payload = await call(tool("onedev_issue"), {
				action: "link",
				linkAction: "add",
				relation: "blocked_by",
				source: "p#3",
				target: "p#1",
			});
			expect(payload).toBeDefined();
			expect(srv.posts).toEqual([{ sourceId: 10, targetId: 12, specId: 3 }]);
		});
	});

	it("link list 的 view 面在 schema 上仍可选（读侧不改语义）", () => {
		expect(enumConsts(props("onedev_issue").view)).toEqual(["blocked_by", "blocking", "all"]);
	});
});

// ---------------------------------------------------------------------------
// 轴 5：`search` 与 `list` 是**同一条**读路径（同一信封、同一载荷）
// ---------------------------------------------------------------------------

describe("轴5 · 消重叠：search 与 list 返回逐字节相同（一条路径）", () => {
	it("同一世界、同一 query ⇒ 信封键集与载荷全等；旧 {count, issues} 投影不得复活", async () => {
		const issues = [
			{ id: 1, number: 1, title: "a", state: "Open", projectPath: PROJECT },
			{ id: 2, number: 2, title: "b", state: "Closed", projectPath: PROJECT },
			{ id: 3, number: 3, title: "c", state: "Open", projectPath: PROJECT },
		];
		await withIssues({ issues }, async () => {
			const issue = tool("onedev_issue");
			const query = '"State" is "Open"';
			const listed = await raw(issue, { action: "list", project: PROJECT, query, limit: 10 });
			const searched = await raw(issue, { action: "search", project: PROJECT, query, limit: 10 });

			expect(searched.text).toBe(listed.text);
			const payload = JSON.parse(listed.text) as Record<string, unknown>;
			expect(Object.keys(payload).sort()).toEqual([
				"issues",
				"nextOffset",
				"returned",
				"truncated",
			]);
			expect(payload.returned).toBe(2);
			// 旧的第二套投影（`src/search.ts` 的 `{count, issues}`）复活即红。
			expect("count" in payload).toBe(false);
			expect(Array.isArray(payload.issues) && payload.issues.length).toBe(2);
		});
	});

	it("search 缺 query ⇒ 零 HTTP 报错（list 允许省略 query，search 不允许）", async () => {
		await withIssues({ issues: oneIssue() }, async (srv) => {
			const payload = await raw(tool("onedev_issue"), { action: "search", project: PROJECT });
			expect(srv.requests).toEqual([]);
			expect(payload.text).toBe("error: action=search requires query");
		});
	});
});
