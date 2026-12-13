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

	it("onedev_act 的 action 枚举 = 9 槽，且**不含** claim/link/search", () => {
		const actual = enumConsts(props("onedev_act").action);
		expect(actual).toEqual([...ACT_ACTIONS_AFTER]);
		for (const moved of MIGRATED) expect(actual).not.toContain(moved);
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

	it("旧家不再声明任何一个搬迁参数（传了就是未知键，不是静默忽略）", () => {
		const actProps = props("onedev_act");
		const leftovers = Object.keys(MIGRATED_PARAMS).filter((name) => name in actProps);
		expect(leftovers).toEqual([]);
	});

	it("search 的 query 在新家是**同一参数**（list 也用它，语义只增注释不改名）", () => {
		const query = props("onedev_issue").query as { type?: string } | undefined;
		expect(query?.type).toBe("string");
	});
});

// ---------------------------------------------------------------------------
// 轴 3：旧家对三个 action 零 HTTP 拒绝，并点名合法 action + 指路新家
// ---------------------------------------------------------------------------

describe("轴3 · onedev_act 传 claim/link/search ⇒ 零 HTTP VALIDATION", () => {
	for (const moved of MIGRATED) {
		it(`action=${moved} ⇒ VALIDATION + 点名 9 个合法 action + hint 指路 onedev_issue`, async () => {
			await withIssues({ issues: oneIssue() }, async (srv) => {
				const payload = await call(tool("onedev_act"), { action: moved, ref: REF });
				// 零 HTTP：被拒的调用一个上游请求都不发（不是"发了再报错"）。
				expect(srv.requests).toEqual([]);
				expect(payload.status).toBe("error");
				expect(payload.code).toBe("VALIDATION");
				const message = String(payload.message);
				for (const legal of ACT_ACTIONS_AFTER) expect(message).toContain(legal);
				expect(message).toContain(moved);
				// 硬切不留 alias，但错误必须**指路**新家（否则调用方只能猜）。
				expect(String(payload.hint)).toContain("onedev_issue");
				expect(String(payload.hint)).toContain(moved);
			});
		});
	}

	it("从未存在的 action 同样走信封（不是裸字符串）且没指路新家", async () => {
		await withIssues({ issues: oneIssue() }, async (srv) => {
			const payload = await call(tool("onedev_act"), { action: "bogusAction" });
			expect(srv.requests).toEqual([]);
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("bogusAction");
			expect(payload.hint).toBeUndefined();
		});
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
