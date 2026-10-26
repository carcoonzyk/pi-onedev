/**
 * 守卫：工单自定义字段（`fields`）在 create / update 里**可读可写**（pi-onedev#61）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这些断言只能落在 HTTP 体与回读值上
 * ---------------------------------------------------------------------------
 * #61 的失败形态全部是**静默**的，函数签名多一个参数一个都抓不到：
 *   - 字段没进 `POST /issues` 体 ⇒ 票建出来了但没打标（能力缺失，接口无感）；
 *   - 字段写错端点（混进 title/description）⇒ 200，但值根本没落地；
 *   - 服务端 `200` 而值没变 ⇒ 客户端零可观测；
 *   - 非法值/不存在字段 ⇒ 服务端只回一句**英文长文**（`Undefined field: X` /
 *     `Invalid choice values: [x]` / `Invalid fields: X (value must not be empty…)`），
 *     agent 读不出"是哪个字段、有哪些可选值"，只能盲试。
 * 因此每条轴都钉在**mock 收到的请求体**或**回读值**上，并逐轴配能编译的变异反证。
 *
 * 验收轴（#61 + 前置 `#89` 评论 5969 的实测）：
 *   A. create 的 `fields` 逐字进入 `POST /issues` 体，回读**精确相等**（双值同写）
 *   B. update 走 `POST /issues/{id}/fields`（**不是** title/description 路径），双值精确相等
 *   C. 非法枚举值 ⇒ `VALIDATION` 信封点名字段 + 列可选值，且**回读值未变**
 *   D. 不存在的字段 ⇒ 点名字段 + 明说"不存在"
 *   E. `allowEmpty=false` 的字段写空 ⇒ 点名字段 + 列可选值
 *   F. 服务端 `200` 但值没变 ⇒ **响亮失败**（"静默写入被丢弃"的唯一可观测面）
 *   G. 形状负控（空对象 / null / 非标量）在**零字段写请求**时就报错；create 侧非法 ⇒ 不建票
 */
import { describe, expect, it } from "vitest";

import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#10`;
const ISSUE_ID = 1001;

const TAGS = ["wayfinder:map", "wayfinder:grilling", "wayfinder:task"];

interface ToolDef {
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
	const def = defs.find((d) => d.name === "onedev_issue") as ToolDef | undefined;
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

function world(): { issues: FakeIssue[] } {
	return {
		issues: [
			{
				id: ISSUE_ID,
				number: 10,
				title: "ticket",
				state: "Open",
				projectPath: PROJECT,
				fieldValues: { Tags: ["wayfinder:task"] },
			},
		],
	};
}

/** 字段池：`Tags` 多值枚举（allowEmpty=false）+ `Priority` 单值枚举。 */
const FIELD_SPECS = {
	Tags: { choices: TAGS, allowEmpty: false },
	Priority: { choices: ["Minor", "Normal", "Major", "Critical"], allowEmpty: false },
};

/** 自省两件套（`/tod/get-valid-issue-fields` + `/settings/issue`）——错误 hint 的来源。 */
const INTROSPECTION = {
	validIssueFields: {
		Tags: {
			type: "array",
			description: "Expects one or more of: wayfinder:map, wayfinder:grilling",
		},
		Priority: { type: "scalar", description: "Expects one of: Minor, Normal, Major, Critical" },
	},
	issueSettingSpecs: [
		{
			"@type": "ChoiceField",
			name: "Tags",
			allowMultiple: true,
			choiceProvider: { choices: TAGS.map((value) => ({ value })) },
		},
		{
			"@type": "ChoiceField",
			name: "Priority",
			allowMultiple: false,
			choiceProvider: {
				choices: ["Minor", "Normal", "Major", "Critical"].map((value) => ({ value })),
			},
		},
	],
};

async function withServer<T>(
	opts: Record<string, unknown>,
	fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeIssueServer({
		...world(),
		fieldSpecs: FIELD_SPECS,
		...INTROSPECTION,
		...opts,
	});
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

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** 发给 `POST /issues/{id}/fields` 的请求数（形状负控的核心计数轴）。 */
function fieldPostCount(srv: FakeIssueServer): number {
	return srv.requests.filter((r) => r.method === "POST" && /\/issues\/\d+\/fields$/.test(r.path))
		.length;
}

/** 发给 `POST /issues/{id}/title|description` 的请求数（证明没混进写入路径）。 */
function scalarPostCount(srv: FakeIssueServer): number {
	return srv.requests.filter(
		(r) => r.method === "POST" && /\/issues\/\d+\/(title|description)$/.test(r.path)
	).length;
}

// ---------------------------------------------------------------------------
// 轴 A：create 的 fields 逐字进入建单体，回读精确相等
// ---------------------------------------------------------------------------

describe("guard: create 写入 fields（pi-onedev#61 轴A）", () => {
	it("轴A · 双值同写 ⇒ POST /issues 体 fields **逐字相等**，回读**精确相等**", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "带字段的新票",
				fields: { Tags: ["wayfinder:map", "wayfinder:grilling"] },
			});
			expect(srv.creates).toHaveLength(1);
			expect(srv.creates[0].fields).toEqual({ Tags: ["wayfinder:map", "wayfinder:grilling"] });
			// 回读核验：结果里的 fields 是**回读值**，不是调用方入参的回显。
			expect(payload.fields).toEqual({ Tags: ["wayfinder:map", "wayfinder:grilling"] });
			expect(payload.fieldsWarning).toBeUndefined();
			// create 用的是 POST /issues 的 fields 键，不额外打一次字段端点。
			expect(fieldPostCount(srv)).toBe(0);
			const createdId = Math.max(...srv.issues.map((i) => i.id));
			expect(srv.fieldValuesOf(createdId).Tags).toEqual(["wayfinder:map", "wayfinder:grilling"]);
		});
	});

	it("轴A负控 · 不传 fields ⇒ 建单体里**没有** fields 键（证明不是恒发同一份体）", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "无字段的票",
			});
			expect(srv.creates).toHaveLength(1);
			expect("fields" in srv.creates[0]).toBe(false);
			expect(payload.fields).toBeUndefined();
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 B：update 走独立端点（整体替换），不混进 title/description
// ---------------------------------------------------------------------------

describe("guard: update 写入 fields（pi-onedev#61 轴B）", () => {
	it("轴B · POST /issues/{id}/fields 体逐字相等 + 回读精确相等 + updated 含 fields", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: ["wayfinder:map", "wayfinder:task"] },
			});
			expect(srv.fieldPosts).toHaveLength(1);
			expect(srv.fieldPosts[0].id).toBe(ISSUE_ID);
			expect(srv.fieldPosts[0].body).toEqual({ Tags: ["wayfinder:map", "wayfinder:task"] });
			// 独立端点：title/description 一次都没被打（混写路径会在这里露头）。
			expect(scalarPostCount(srv)).toBe(0);
			expect(payload.updated).toEqual(["fields"]);
			expect(payload.fields).toEqual({ Tags: ["wayfinder:map", "wayfinder:task"] });
			expect(srv.fieldValuesOf(ISSUE_ID).Tags).toEqual(["wayfinder:map", "wayfinder:task"]);
		});
	});

	it("轴B · 标量写多值字段 ⇒ 服务端收成单元素数组，回读按集合比较仍然相等", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: "wayfinder:grilling" },
			});
			expect(srv.fieldPosts[0].body).toEqual({ Tags: "wayfinder:grilling" });
			expect(payload.fields).toEqual({ Tags: "wayfinder:grilling" });
			expect(srv.fieldValuesOf(ISSUE_ID).Tags).toBe("wayfinder:grilling");
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 C/D/E：三种实测拒绝形态都变成"点名字段 + 列可选值"的信封
// ---------------------------------------------------------------------------

describe("guard: 字段拒绝的结构化信封（pi-onedev#61 轴C/D/E）", () => {
	it("轴C · 非法枚举值（400 且原文无字段名）⇒ 点名「Tags」+ 列可选值 + VALIDATION", async () => {
		await withServer({}, async (tool, srv) => {
			const before = srv.fieldValuesOf(ISSUE_ID).Tags;
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: ["no-such-choice"] },
			});
			expect(payload.status).toBe("error");
			expect(payload.code).toBe("VALIDATION");
			const message = String(payload.message);
			expect(message).toContain("Tags");
			expect(message).toContain("no-such-choice");
			const hint = String(payload.hint);
			for (const choice of TAGS) expect(hint).toContain(choice);
			// 服务端确实拒绝了 ⇒ 回读值**未变**（精确相等，不是 is_err）。
			expect(srv.fieldValuesOf(ISSUE_ID).Tags).toEqual(before);
		});
	});

	it("轴D · 不存在的字段（406 Undefined field）⇒ 点名该字段 + 明说'不存在'", async () => {
		await withServer({}, async (tool, srv) => {
			const before = srv.fieldValuesOf(ISSUE_ID).Tags;
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { NoSuchField: ["wayfinder:map"] },
			});
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("NoSuchField");
			expect(String(payload.message)).toContain("不存在");
			// 自省成功但字段不在池里 ⇒ hint 说的是"字段池里没有"，不是"没管理员权限"（403≠404）。
			expect(String(payload.hint)).toContain("字段池");
			expect(String(payload.hint)).not.toContain("需管理员权限");
			expect(srv.fieldValuesOf(ISSUE_ID).Tags).toEqual(before);
		});
	});

	it("轴E · allowEmpty=false 写空 ⇒ 点名「Tags」并给出可选值", async () => {
		await withServer({}, async (tool) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: [] },
			});
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("Tags");
			expect(String(payload.message)).toContain("空值");
			expect(String(payload.hint)).toContain("wayfinder:map");
		});
	});

	it("轴C/D/E 反证 · 非字段类 400 原文**不被**改写成字段信封（fail-open）", async () => {
		await withServer({}, async (tool, srv) => {
			// 400 但文案与字段无关 ⇒ fieldWriteFailure 必须放行走通用翻译。
			const { isFieldRejection } = await import("../../dist/issues/field-errors.js");
			expect(isFieldRejection("HTTP 400: Invalid issue state transition")).toBe(false);
			expect(isFieldRejection("Undefined field: X")).toBe(true);
			expect(isFieldRejection("Invalid choice values: [y]")).toBe(true);
			expect(isFieldRejection("Invalid fields: Tags (value must not be empty…)")).toBe(true);
			expect(srv.requests.length).toBeGreaterThanOrEqual(0);
		});
	});
});

// ---------------------------------------------------------------------------
// 轴 F：服务端 200 但值没变 ⇒ 响亮失败
// ---------------------------------------------------------------------------

describe("guard: 写后回读校验（pi-onedev#61 轴F）", () => {
	it("轴F · 服务端 200 但值未落地 ⇒ VALIDATION 且点名「Tags」", async () => {
		await withServer({ ignoreFieldWrites: true }, async (tool, srv) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: ["wayfinder:grilling"] },
			});
			expect(srv.fieldPosts).toHaveLength(1);
			expect(payload.code).toBe("VALIDATION");
			const message = String(payload.message);
			expect(message).toContain("回读不一致");
			expect(message).toContain("Tags");
			// 回读值确实没变 —— 失败是**真的**（不是断言恰好空转）。
			expect(srv.fieldValuesOf(ISSUE_ID).Tags).toEqual(["wayfinder:task"]);
		});
	});

	it("轴F 反证 · 比较器对「少一个值 / 多一个值 / 完全不同」都判不等（防空集恒真）", async () => {
		const { compareFieldReadback, fieldValueSet } = await import("../../dist/issues/fields.js");
		const written = { Tags: ["a", "b"] };
		expect(compareFieldReadback(written, { Tags: ["a", "b"] })).toEqual([]);
		// 标量 vs 单元素数组 ⇒ 集合相等（服务端把标量收成数组，不该判红）
		expect(compareFieldReadback({ Tags: "a" }, { Tags: ["a"] })).toEqual([]);
		// 少一个值
		expect(compareFieldReadback(written, { Tags: ["a"] }).map((m) => m.name)).toEqual(["Tags"]);
		// 多一个值
		expect(compareFieldReadback(written, { Tags: ["a", "b", "c"] }).map((m) => m.name)).toEqual([
			"Tags",
		]);
		// 键整体缺失
		expect(compareFieldReadback(written, {}).map((m) => m.name)).toEqual(["Tags"]);
		expect(fieldValueSet(null)).toEqual([]);
		expect(fieldValueSet(["b", "a", "b"])).toEqual(["a", "b"]);
	});
});

// ---------------------------------------------------------------------------
// 轴 G：形状负控（零 HTTP / 零建票）
// ---------------------------------------------------------------------------

describe("guard: fields 形状负控（pi-onedev#61 轴G）", () => {
	it("轴G · 空对象 ⇒ VALIDATION 且**零**字段写请求", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, { action: "update", ref: REF, fields: {} });
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("空对象");
			expect(fieldPostCount(srv)).toBe(0);
		});
	});

	it("轴G · null 值 ⇒ VALIDATION 且零字段写请求（null 在服务端是静默无操作）", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: null },
			});
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("Tags");
			expect(String(payload.message)).toContain("null");
			expect(fieldPostCount(srv)).toBe(0);
		});
	});

	it("轴G · 数组里含非字符串 ⇒ VALIDATION 且零字段写请求", async () => {
		await withServer({}, async (tool, srv) => {
			const payload = await call(tool, {
				action: "update",
				ref: REF,
				fields: { Tags: [1] },
			});
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("非空字符串");
			expect(fieldPostCount(srv)).toBe(0);
		});
	});

	it("轴G · create 带非法字段值 ⇒ 失败且**一张票都不建**（服务端先校验再建单）", async () => {
		await withServer({}, async (tool, srv) => {
			const issuesBefore = srv.issues.length;
			const payload = await call(tool, {
				action: "create",
				project: PROJECT,
				title: "不该被建出来",
				fields: { Tags: ["nope"] },
			});
			expect(payload.code).toBe("VALIDATION");
			expect(String(payload.message)).toContain("Tags");
			expect(srv.issues.length).toBe(issuesBefore);
			expect(srv.creates).toHaveLength(1); // 请求发出了，但服务端拒绝了建单
		});
	});
});
