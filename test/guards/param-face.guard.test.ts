/**
 * 守卫：**参数面硬校验** —— 未知键 / 跨 action 的键一律 `VALIDATION` 点名，绝不静默忽略
 * （pi-onedev#216 ②；判据 = `pi-onedev#206` resolution 13562 §2「未知名参数 ⇒ 硬校验」）。
 *
 * ---------------------------------------------------------------------------
 * 病史（决策票 #206 的一手证据 comment 13547 §2）
 * ---------------------------------------------------------------------------
 * `onedev_comment(action:"add", ref, body)` —— 正确键是 `content` —— 返回 `{}`、零评论、
 * 零 VALIDATION。模型**有理由**相信那一次调用成功了（它就返回了对象），于是错误输入直接
 * 变成静默空操作。决议否决了"软提示"档：不阻断等于没提示。
 *
 * 判据因此必须是**行为**的三条：
 *  1. 未知键 ⇒ `VALIDATION` 信封，报文点名被拒的键 + **列出该 action 的合法键**；
 *  2. 该拒绝发生在**任何上游请求之前**（`srv.requests` 为空 —— 服务端事实，不是推断）；
 *  3. **action 域**：一个键只在**它所属的 action** 上合法（`action → allowed params` 映射）。
 *     兄弟 action 独有的键传错位置 ⇒ 同样 `VALIDATION`，且报文点名它属于哪个 action。
 *     （`#206` §2 的原文要求："多动作工具共用参数的场景用 `action → allowed params` 映射
 *     表达，不全局放开"。）
 *
 * 负控（防过宽守卫把合法调用一起杀掉）：每叶一个**合法基线调用**必须不被判成参数错 ——
 * 一个"全部拒绝"的守卫能让轴1 全绿而插件全瘫，那种绿没有意义。
 */
import { describe, expect, it } from "vitest";

import { PARAM_FACE, allowedParams } from "../../dist/runtime/param-face.js";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";
import { collectToolExecutors, collectToolSurface } from "../support/tool-surface-snapshot.js";

const executors = await collectToolExecutors(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#1`;

function world(): FakeIssue[] {
	return [{ id: 101, number: 1, title: "t", state: "Open", projectPath: PROJECT }];
}

interface Envelope {
	status?: string;
	code?: string;
	message?: string;
	hint?: string;
}

/** 返回信封视图；裸文本出口（老形态）给 `null`，由调用方按语境决定是否可接受。 */
async function call(
	tool: string,
	params: Record<string, unknown>
): Promise<{ envelope: Envelope | null; text: string }> {
	const execute = executors.get(tool);
	if (execute === undefined) throw new Error(`注册面里没有 ${tool}`);
	const res = await execute("t", params);
	const text = res.content[0]?.text ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { envelope: null, text };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		return { envelope: null, text };
	return { envelope: parsed as Envelope, text };
}

async function withServer<T>(fn: (srv: FakeIssueServer) => Promise<T>): Promise<T> {
	const srv = await startFakeIssueServer({ issues: world() });
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

/**
 * 每叶一条**合法基线**（负控用）+ 一个未知键探针。
 * 基线里出现的键也用于断言"报文列出了合法键"（不是"报文随便有点字"）。
 */
const LEAVES: ReadonlyArray<{
	tool: string;
	baseline: Record<string, unknown>;
	/** 该 action 一定合法、且必须出现在报文的"合法参数"清单里的键。 */
	mustBeListed: readonly string[];
}> = [
	{
		tool: "onedev_issue",
		baseline: { action: "get", ref: REF },
		mustBeListed: ["action", "ref", "include", "exclude", "verbose"],
	},
	{
		tool: "onedev_comment",
		baseline: { action: "list", ref: REF },
		mustBeListed: ["action", "ref", "limit", "offset", "order"],
	},
	{
		tool: "onedev_plan",
		baseline: { action: "projects" },
		mustBeListed: ["action", "project", "name", "description", "limit"],
	},
	{
		tool: "onedev_meta",
		baseline: { action: "context", contextAction: "whoami" },
		mustBeListed: ["action", "contextAction"],
	},
	{
		tool: "onedev_frontier",
		baseline: { project: PROJECT },
		mustBeListed: ["project", "mapRef", "limit", "closedStates", "account"],
	},
	{
		tool: "onedev_pull",
		baseline: { limit: 1 },
		mustBeListed: ["pullId", "query", "limit", "account"],
	},
	{
		tool: "onedev_build",
		baseline: { limit: 1 },
		mustBeListed: [
			"buildId",
			"buildLogs",
			"problems",
			"tests",
			"jobs",
			"trigger",
			"wait",
			"waitTimeoutSec",
			"cancel",
			"rebuild",
			"reason",
			"query",
			"limit",
			"account",
		],
	},
	{
		tool: "onedev_attach",
		baseline: { ref: REF },
		mustBeListed: [
			"ref",
			"attachmentPath",
			"attachmentName",
			"attachmentUrl",
			"outputPath",
			"overwrite",
			"project",
			"account",
		],
	},
	{
		tool: "onedev_settings",
		baseline: { project: PROJECT, branch: "main", jobNames: ["build"] },
		mustBeListed: [
			"project",
			"branch",
			"jobNames",
			"requireStrictBuilds",
			"dryRun",
			"confirm",
			"snapshot",
			"account",
		],
	},
	{
		tool: "onedev_migrate",
		baseline: { refs: `${PROJECT}#1`, targetProject: PROJECT },
		mustBeListed: [
			"scope",
			"mode",
			"refs",
			"targetProject",
			"project",
			"commentIds",
			"targetRef",
			"deleteSource",
			"tombstone",
			"dryRun",
			"includeAttachments",
			"confirm",
			"account",
		],
	},
];

const UNKNOWN_KEY = "definitelyNotAParam";

describe("轴1 · 未知键 ⇒ VALIDATION 点名 + 列合法键 + 零上游请求（10 叶全域）", () => {
	for (const leaf of LEAVES) {
		it(`${leaf.tool}：未知键 ${UNKNOWN_KEY} 被拒，报文点名它并列出合法键`, async () => {
			await withServer(async (srv) => {
				srv.reset();
				const { envelope, text } = await call(leaf.tool, {
					...leaf.baseline,
					[UNKNOWN_KEY]: 1,
				});
				expect(text, "未知键没有被拒（调用方会以为它生效了）").toContain(UNKNOWN_KEY);
				expect(envelope, `未知键没有落成错误信封：${text}`).not.toBeNull();
				expect(envelope?.status, `未知键没有落成错误信封：${text}`).toBe("error");
				expect(envelope?.code).toBe("VALIDATION");
				const message = envelope?.message ?? "";
				expect(message, "报文没有点名被拒的键").toContain(UNKNOWN_KEY);
				for (const key of leaf.mustBeListed) {
					expect(message, `报文没有列出该 action 的合法键 ${key}：${message}`).toContain(key);
				}
				expect(srv.requests, "被拒的调用发出过上游请求（判据必须在 makeClient 之前）").toEqual([]);
			});
		});
	}
});

describe("轴2 · action 域：兄弟 action 独有的键传错位置 ⇒ VALIDATION（不全局放开）", () => {
	const CROSS: ReadonlyArray<{
		tool: string;
		params: Record<string, unknown>;
		key: string;
		ownedBy: string;
	}> = [
		// `#156`：start 只对 claim 有意义（过去这条判据手写在 issue.ts 里，本票收进映射表）。
		{
			tool: "onedev_issue",
			params: { action: "get", ref: REF, start: true },
			key: "start",
			ownedBy: "claim",
		},
		// `#42`：descriptionEdits 只对 update 有意义（同上，判据同一处）。
		{
			tool: "onedev_issue",
			params: { action: "get", ref: REF, descriptionEdits: [{ oldText: "a", newText: "b" }] },
			key: "descriptionEdits",
			ownedBy: "update",
		},
		{ tool: "onedev_issue", params: { action: "list", view: "all" }, key: "view", ownedBy: "link" },
		{
			tool: "onedev_comment",
			params: { action: "add", ref: REF, content: "x", order: "desc" },
			key: "order",
			ownedBy: "list",
		},
		{
			tool: "onedev_plan",
			params: { action: "audit", ref: REF, minutes: 5 },
			key: "minutes",
			ownedBy: "worklog",
		},
		{
			tool: "onedev_meta",
			params: { action: "context", contextAction: "whoami", branch: "main" },
			key: "branch",
			ownedBy: "schema",
		},
	];

	for (const probe of CROSS) {
		it(`${probe.tool}：${probe.key} 在 action=${String(probe.params.action)} 上被拒，并点名它属于 ${probe.ownedBy}`, async () => {
			await withServer(async (srv) => {
				srv.reset();
				const { envelope } = await call(probe.tool, probe.params);
				expect(envelope?.code, `报文：${envelope?.message}`).toBe("VALIDATION");
				const message = envelope?.message ?? "";
				expect(message, "报文没有点名被拒的键").toContain(probe.key);
				expect(message, `报文没有点名该键属于 action=${probe.ownedBy}：${message}`).toContain(
					`${probe.key} 只用于 action=${probe.ownedBy}`
				);
				expect(srv.requests).toEqual([]);
			});
		});
	}
});

const surface = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);

describe("轴4 · census：参数面表 ≡ 注册面 schema（双向对账，无孤儿 / 无幽灵）", () => {
	const propertiesOf = (name: string): string[] => {
		const entry = surface.tools.find((t) => t.name === name);
		if (entry === undefined) throw new Error(`注册面里没有 ${name}`);
		const props = entry.parameters.properties as Record<string, unknown> | undefined;
		if (props === undefined) throw new Error(`${name} 的 parameters 没有 properties`);
		return Object.keys(props).sort();
	};

	it("表的键集 ≡ 注册面工具集合（双向：漏登记 / 幽灵登记都判红）", () => {
		expect(Object.keys(PARAM_FACE).sort()).toEqual(surface.tools.map((t) => t.name).sort());
	});

	it("每个工具：表里申报的键集 ≡ schema.properties 键集（逐叶，全域）", () => {
		const drifted: string[] = [];
		for (const tool of surface.tools) {
			const face = PARAM_FACE[tool.name];
			if (face === undefined) {
				drifted.push(`${tool.name}: 表里没登记`);
				continue;
			}
			const declared = Object.keys(face.accepted).sort();
			const actual = propertiesOf(tool.name);
			if (JSON.stringify(declared) !== JSON.stringify(actual)) {
				const orphan = declared.filter((k) => !actual.includes(k));
				const ghost = actual.filter((k) => !declared.includes(k));
				drifted.push(`${tool.name}: 表多出[${orphan.join(",")}] 表缺失[${ghost.join(",")}]`);
			}
		}
		expect(
			drifted,
			"参数面表与注册面 schema 漂移（孤儿=表里多出的键，幽灵=schema 有而表没有）"
		).toEqual([]);
	});

	it("多动作叶：表的 action 名单 ≡ schema 里 action 的枚举常量（顺序与取值都钉住）", () => {
		const drifted: string[] = [];
		for (const tool of surface.tools) {
			const face = PARAM_FACE[tool.name];
			if (face === undefined) continue;
			const anyOf = (tool.parameters.properties as Record<string, unknown> | undefined)?.action as
				| { anyOf?: { const?: unknown }[] }
				| undefined;
			const consts = (anyOf?.anyOf ?? []).map((o) => o.const);
			if (face.actions === null) {
				if (consts.length > 0) drifted.push(`${tool.name}: 单动作叶却声明了 action 枚举`);
				continue;
			}
			if (JSON.stringify(consts) !== JSON.stringify([...face.actions])) {
				drifted.push(`${tool.name}: schema=[${consts.join(",")}] 表=[${face.actions.join(",")}]`);
			}
		}
		expect(drifted).toEqual([]);
	});

	it("每个 action 的 allowed 键集非空、且都含 action 自身（防空表恒真 / 防把 action 漏在门外）", () => {
		const bad: string[] = [];
		for (const [name, face] of Object.entries(PARAM_FACE)) {
			if (face.actions === null) {
				if (allowedParams(name).length === 0) bad.push(`${name}: 单动作叶 allowed 为空`);
				continue;
			}
			for (const action of face.actions) {
				const allowed = allowedParams(name, action);
				if (allowed.length === 0) bad.push(`${name}(${action}): allowed 为空`);
				if (!allowed.includes("action")) bad.push(`${name}(${action}): 合法面里没有 action`);
			}
		}
		expect(bad).toEqual([]);
	});

	it("负控：从表里删掉一个键 ⇒ 上面的键集相等断言必须爆红（不是恒绿）", () => {
		const face = PARAM_FACE.onedev_issue;
		if (face === undefined) throw new Error("夹具失效：表里没有 onedev_issue");
		const mutated = Object.fromEntries(
			Object.entries(face.accepted).filter(([key]) => key !== "start")
		);
		expect(JSON.stringify(Object.keys(mutated).sort())).not.toBe(
			JSON.stringify(propertiesOf("onedev_issue"))
		);
		expect(JSON.stringify(Object.keys(face.accepted).sort())).toBe(
			JSON.stringify(propertiesOf("onedev_issue"))
		);
	});
});

describe("轴3 · 负控：合法基线调用不被参数面守卫误杀", () => {
	for (const leaf of LEAVES) {
		it(`${leaf.tool}：合法基线不被判成参数错（过宽的守卫会在这里红）`, async () => {
			await withServer(async (srv) => {
				srv.reset();
				const { envelope, text } = await call(leaf.tool, leaf.baseline);
				const message = envelope?.message ?? text;
				expect(envelope?.code, `合法基线被判成参数错：${message}`).not.toBe("VALIDATION");
				expect(message).not.toContain("未知参数");
			});
		});
	}
});
