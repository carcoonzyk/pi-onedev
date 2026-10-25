/**
 * 守卫：**端点能力诊断**与**变更载荷归一**的可辨性（pi-onedev#64 / #73）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这条守卫（要防的具体病史）
 * ---------------------------------------------------------------------------
 * #73 的要求是"把「无权限」与「端点不存在」区分开，不许一律报成失败"。最省事的实现是
 * 一个 `try/catch` 把所有非 2xx 都写成 `ok:false`——它**能编译、能跑、日志好看**，而且
 * 任何只断言"返回了对象"的测试对它完全失明。所以本守卫的判据必须落在
 * **`403 ⇒ forbidden`、`404 ⇒ not-found`、`406 ⇒ unavailable` 的精确串**上，
 * 并且三条路径**两两不相等**（把三者压成同一个词必须判红）。
 *
 * #64 的审计流同理：`IssueDescriptionChangeData` 携带**整篇正文**。守卫要钉两件事：
 *   1. 21 个已知 `@type` **一个都不能落进 unknown 分支**（Q5 零存在性哨兵：`unruled === 0`）；
 *   2. 未知 `@type` 必须 `unknown: true` 且列出字段名——否则"全都认识"可以靠把
 *      fallback 写成 `unknown:false` 伪装出来。
 *
 * 全部断言穿过 `dist` 编译产物：纯函数 + 真 HTTP（本地假服务）。
 */
import { describe, expect, it } from "vitest";

import { MAX_SUMMARY_CHARS, kindOf, summarizeChange } from "../../dist/audit.js";
import {
	DIAGNOSES,
	type Diagnosis,
	diagnosisFromStatus,
	probeEndpoint,
	shapeMatches,
} from "../../dist/capability-probe.js";
import { type InstanceCapability, withCapability } from "../../dist/capability.js";
import { OneDevError } from "../../dist/client.js";
import { startFakeActServer } from "../support/fake-act-server.js";

// ---------------------------------------------------------------------------
// ① 诊断枚举：封闭集合 + 403 ≠ 404 ≠ 406
// ---------------------------------------------------------------------------

describe("guard: 诊断分类器（#73）", () => {
	it("DIAGNOSES 是封闭集合（顺序与成员即契约）", () => {
		expect([...DIAGNOSES]).toEqual([
			"ok",
			"auth",
			"forbidden",
			"not-found",
			"unavailable",
			"drift",
			"error",
		]);
	});

	it("状态映射逐档精确（403 必须 forbidden，不是 UNKNOWN 也不是 not-found）", () => {
		const table: [number, Diagnosis][] = [
			[401, "auth"],
			[403, "forbidden"],
			[404, "not-found"],
			[406, "unavailable"],
			[500, "error"],
			[503, "error"],
			[418, "error"],
		];
		for (const [status, expected] of table) {
			expect(diagnosisFromStatus(status), `status=${status}`).toBe(expected);
		}
	});

	it("C2 可判别：403 / 404 / 406 三档两两不相等（压成同一个词必红）", () => {
		const forbidden = diagnosisFromStatus(403);
		const notFound = diagnosisFromStatus(404);
		const unavailable = diagnosisFromStatus(406);
		expect(new Set([forbidden, notFound, unavailable]).size).toBe(3);
		expect(forbidden).not.toBe(notFound);
	});

	it("形状判据：2xx 不等于契约成立（array/object/text/number 各有判据）", () => {
		expect(shapeMatches([], "array")).toBe(true);
		expect(shapeMatches({}, "array")).toBe(false);
		expect(shapeMatches({}, "object")).toBe(true);
		expect(shapeMatches([], "object")).toBe(false);
		expect(shapeMatches("x", "text")).toBe(true);
		expect(shapeMatches(undefined, "text")).toBe(false);
		expect(shapeMatches(1, "number")).toBe(true);
		expect(shapeMatches("1", "number")).toBe(false);
	});

	it("真 HTTP：200 形状对 ⇒ ok；200 形状错 ⇒ drift（不被当成 ok）", async () => {
		const srv = await startFakeActServer({
			issues: [],
			validIssueLinks: ["Related"],
			validIssueFields: {},
		});
		try {
			const ok = await probeEndpoint(srv.cli, {
				label: "links",
				path: "/tod/get-valid-issue-links",
				expect: "array",
			});
			expect(ok.diagnosis).toBe("ok");
			expect(ok.httpStatus).toBe(200);
			const drift = await probeEndpoint(srv.cli, {
				label: "links-as-object",
				path: "/tod/get-valid-issue-links",
				expect: "object",
			});
			expect(drift.diagnosis).toBe("drift");
			expect(drift.message).toContain("期望 object");
		} finally {
			await srv.stop();
		}
	});

	it("真 HTTP：403/404/406 三条路径落到三个不同诊断（不是一句失败）", async () => {
		const forbidden = await startFakeActServer({ issues: [], settingsStatus: 403 });
		try {
			const r = await probeEndpoint(forbidden.cli, { label: "s", path: "/settings/issue" });
			expect([r.diagnosis, r.httpStatus]).toEqual(["forbidden", 403]);
		} finally {
			await forbidden.stop();
		}
		const missing = await startFakeActServer({ issues: [], missingRoutes: ["settings"] });
		try {
			const r = await probeEndpoint(missing.cli, { label: "s", path: "/settings/issue" });
			expect([r.diagnosis, r.httpStatus]).toEqual(["not-found", 404]);
		} finally {
			await missing.stop();
		}
		const unavailable = await startFakeActServer({
			issues: [],
			settingsStatus: 406,
		});
		try {
			const r = await probeEndpoint(unavailable.cli, { label: "s", path: "/settings/issue" });
			expect([r.diagnosis, r.httpStatus]).toEqual(["unavailable", 406]);
		} finally {
			await unavailable.stop();
		}
	});

	it("能力缺口只认服务端原话：订阅 / 时间跟踪 可归因，说不出原因就继续抛错", async () => {
		// 真 `OneDevError`（能力识别只看 `status` 与**服务端原话**，不用鸭子类型）
		const err = (message: string, status: number) => new OneDevError(message, status);
		const allowed: InstanceCapability[] = ["subscription", "project-time-tracking"];
		const attempt = (message: string, status: number, caps: InstanceCapability[]) =>
			withCapability(async () => {
				throw err(message, status);
			}, caps);

		const sub = await attempt(
			"HTTP 406: An active subscription is required for this feature",
			406,
			allowed
		);
		expect(sub.ok).toBe(false);
		expect(!sub.ok && sub.missing).toEqual(["subscription"]);
		expect(!sub.ok && sub.diagnosis).toBe("unavailable");

		const tt = await attempt(
			"HTTP 406: Time tracking needs to be enabled for the project",
			406,
			allowed
		);
		expect(!tt.ok && tt.missing).toEqual(["project-time-tracking"]);

		// 未归因的 406（迭代层级不对）不得冒充能力缺口 ⇒ 原样抛
		await expect(
			attempt("HTTP 406: Iteration is not defined in project hierarchy of the issue", 406, allowed)
		).rejects.toThrow(/Iteration is not defined/);
		// allowed 之外的缺口不归因
		await expect(
			attempt("HTTP 406: An active subscription is required", 406, [])
		).rejects.toThrow();
		// 403 永远不是"能力缺口"——那是权限，必须继续抛给错误信封
		await expect(attempt("HTTP 403: Forbidden", 403, allowed)).rejects.toThrow();
	});
});

// ---------------------------------------------------------------------------
// ② 审计载荷归一：21 个已知 @type 必须全部有专属规则（零存在性哨兵）
// ---------------------------------------------------------------------------

/** OneDev 16.5.6 `model/support/issue/changedata/` 下的全部 change 类型（一手枚举）。 */
const KNOWN_CHANGE_CORPUS: { type: string; data: Record<string, unknown> }[] = [
	{
		type: "IssueStateChangeData",
		data: { oldState: "Open", newState: "Closed", oldFields: {}, newFields: {} },
	},
	{ type: "IssueTitleChangeData", data: { oldTitle: "a", newTitle: "b" } },
	{ type: "IssueDescriptionChangeData", data: { oldDescription: "", newDescription: "x" } },
	{
		type: "IssueFieldChangeData",
		data: {
			oldFields: {},
			newFields: { Type: { name: "Type", type: "Enumeration", values: ["Bug"] } },
		},
	},
	{ type: "IssueConfidentialChangeData", data: { oldConfidential: false, newConfidential: true } },
	{ type: "IssueProjectChangeData", data: { oldProject: "a/b", newProject: "a/c" } },
	{ type: "IssueIterationAddData", data: { iteration: "Sprint 1" } },
	{ type: "IssueIterationRemoveData", data: { iteration: "Sprint 1" } },
	{ type: "IssueIterationChangeData", data: { oldIterations: [], newIterations: ["Sprint 1"] } },
	{
		type: "IssueLinkAddData",
		data: { linkName: "Blocks", opposite: false, linkedIssueNumber: "#12" },
	},
	{
		type: "IssueLinkRemoveData",
		data: { linkName: "Blocks", opposite: false, linkedIssueNumber: "#12" },
	},
	{
		type: "IssueLinkChangeData",
		data: { linkName: "Related", opposite: true, linkedIssueNumber: "#12" },
	},
	{ type: "IssueOwnEstimatedTimeChangeData", data: { oldValue: 0, newValue: 120 } },
	{ type: "IssueOwnSpentTimeChangeData", data: { oldValue: 0, newValue: 60 } },
	{ type: "IssueTotalEstimatedTimeChangeData", data: { oldValue: 0, newValue: 240 } },
	{ type: "IssueTotalSpentTimeChangeData", data: { oldValue: 0, newValue: 90 } },
	{ type: "IssueReferencedFromIssueData", data: { issueId: 1686 } },
	{ type: "IssueReferencedFromCodeCommentData", data: { commentId: 77 } },
	{ type: "IssueReferencedFromPullRequestData", data: { requestId: 88 } },
	{ type: "IssueCommentRemoveData", data: {} },
	{
		type: "IssueBatchUpdateData",
		data: {
			oldState: "Open",
			newState: "Closed",
			oldConfidential: false,
			newConfidential: true,
			oldIterations: [],
			newIterations: ["Sprint 1"],
			oldFields: {},
			newFields: {},
		},
	},
];

describe("guard: 变更载荷归一（#64）", () => {
	it("kindOf 派生：Issue<X>ChangeData → x_change（含多词与缩写形态）", () => {
		expect(kindOf("IssueStateChangeData")).toBe("state_change");
		expect(kindOf("IssueOwnEstimatedTimeChangeData")).toBe("own_estimated_time_change");
		expect(kindOf("IssueReferencedFromPullRequestData")).toBe("referenced_from_pull_request");
		expect(kindOf("IssueBatchUpdateData")).toBe("batch_update");
		expect(kindOf("")).toBe("unknown");
	});

	it("Q5 零存在性哨兵：21 个已知 @type 落进 unknown 分支的**恰好 0 个**", () => {
		const results = KNOWN_CHANGE_CORPUS.map((c) => ({
			type: c.type,
			...summarizeChange({ "@type": c.type, ...c.data }),
		}));
		const unruled = results.filter((r) => r.unknown).map((r) => r.type);
		expect(unruled, `这些已知类型没有专属规则：${unruled.join(", ")}`).toEqual([]);
		expect(unruled.length).toBe(0);
	});

	it("kind 集合精确对拍（规则表被改写/删除必红）", () => {
		const kinds = KNOWN_CHANGE_CORPUS.map(
			(c) => summarizeChange({ "@type": c.type, ...c.data }).kind
		);
		expect(kinds).toEqual([
			"state_change",
			"title_change",
			"description_change",
			"field_change",
			"confidential_change",
			"project_change",
			"iteration_add",
			"iteration_remove",
			"iteration_change",
			"link_add",
			"link_remove",
			"link_change",
			"own_estimated_time_change",
			"own_spent_time_change",
			"total_estimated_time_change",
			"total_spent_time_change",
			"referenced_from_issue",
			"referenced_from_code_comment",
			"referenced_from_pull_request",
			"comment_remove",
			"batch_update",
		]);
	});

	it("摘要必须有界且点名两边取值（不是一句「changed」）", () => {
		for (const c of KNOWN_CHANGE_CORPUS) {
			const r = summarizeChange({ "@type": c.type, ...c.data });
			expect(r.summary.length, `${c.type} 摘要超长`).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
			expect(r.summary.trim().length, `${c.type} 摘要为空`).toBeGreaterThan(0);
		}
		const state = summarizeChange({
			"@type": "IssueStateChangeData",
			oldState: "Open",
			newState: "Closed",
		});
		expect(state.summary).toContain("Open");
		expect(state.summary).toContain("Closed");
		const title = summarizeChange({
			"@type": "IssueTitleChangeData",
			oldTitle: "a",
			newTitle: "b",
		});
		expect(title.summary).toContain('"a"');
		expect(title.summary).toContain('"b"');
	});

	it("正文类变更只报字符数（**任何正文内容**都不许进摘要）", () => {
		// 用带可识别标记的正文：整篇泄、前缀截断泄、中段泄，三种形态都必须被抓到
		const body = `TOKEN_ALPHA TOKEN_BETA ${"y".repeat(5000)}`;
		const r = summarizeChange({
			"@type": "IssueDescriptionChangeData",
			oldDescription: "x",
			newDescription: body,
		});
		expect(r.summary).not.toContain("TOKEN_ALPHA");
		expect(r.summary).not.toContain("TOKEN_BETA");
		expect(r.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
		expect(r.detail?.newChars).toBe(body.length);
		expect(r.detail?.oldChars).toBe(1);
	});

	it("🔴 反证：未知 @type 必须 unknown=true 且列出字段名（不许静默认识）", () => {
		const r = summarizeChange({ "@type": "IssueSomethingBrandNewChangeData", alpha: 1, beta: 2 });
		expect(r.unknown).toBe(true);
		expect(r.kind).toBe("something_brand_new_change");
		expect(r.summary).toContain("alpha");
		expect(r.summary).toContain("beta");
		expect(r.detail?.fields).toEqual(["alpha", "beta"]);
		// 命名不符 OneDev 约定的类型同样走 fallback（kind 只按字面派生，不猜语义）
		expect(summarizeChange({ "@type": "WeirdPayload", z: 1 }).kind).toBe("weird_payload");
	});
});
