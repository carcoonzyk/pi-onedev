/**
 * 判据：服务端**契约自省**面（pi-onedev#73）。
 *
 * ---------------------------------------------------------------------------
 * 每个轴为什么这样断言
 * ---------------------------------------------------------------------------
 * 1. **分层自省**：`/tod/get-valid-issue-fields` 只给 `{type, description}`（枚举藏在
 *    `"Expects one of: A, B"` 散文里），结构化值与色值只在**管理员**端点
 *    `/settings/issue.fieldSpecs[].choiceProvider.choices[]`。判据：可读时
 *    `choices` 逐值 + 色值全等、`choicesSource:"issue-setting"`；不可读时**主数据照发**
 *    （`ok:true`、`choices:null`）且 `enrichment.diagnosis === "forbidden"`。
 *    ——「无权限」不等于「失败」，也不等于「端点不存在」。
 * 2. **403 与 404 必须可辨**：两次运行（`settingsStatus:403` vs `missingRoutes:["settings"]`）
 *    的 diagnosis 必须分别精确等于 `forbidden` / `not-found`，不能都落到同一个词。
 * 3. **查询 DSL 自省不能整段倒**：实测 10.9KB。判据是 `totalChars` = 原文长度、
 *    `returnedChars` = maxChars、`truncated:true`，三者互相自洽。
 * 4. **提交规范**：未配置时服务端回 null ⇒ `applies:false`（不是"空字符串要求"）。
 */
import { describe, expect, it } from "vitest";

import { type FakeActServer, startFakeActServer } from "./support/fake-act-server.js";

const { default: register } = await import(new URL("../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const ISSUE_ID = 1404;
const REF = `${PROJECT}#64`;

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadActTool(): ToolDef {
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

async function withActServer<T>(
	opts: Parameters<typeof startFakeActServer>[0],
	fn: (srv: FakeActServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeActServer(opts);
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = srv.base;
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

async function callAct(params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await loadActTool().execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const issue = { id: ISSUE_ID, number: 64, title: "自省", state: "Open", projectPath: PROJECT };

const VALID_FIELDS = {
	Type: { type: "string", description: "Expects one of: Bug, Task" },
	Assignees: {
		description: "Expects user login names",
		type: "array",
		items: { type: "string" },
		uniqueItems: true,
	},
};

const FIELD_SPECS = [
	{
		"@type": "ChoiceField",
		name: "Type",
		allowMultiple: false,
		choiceProvider: {
			"@type": "SpecifiedChoices",
			choices: [
				{ value: "Bug", color: "#F64E60" },
				{ value: "Task", color: "#8950FC" },
			],
		},
	},
	{
		"@type": "UserChoiceField",
		name: "Assignees",
		allowMultiple: true,
		choiceProvider: null,
	},
];

const base = { issues: [issue], validIssueFields: VALID_FIELDS, fieldSpecs: FIELD_SPECS };

describe("#73 字段与链接自省", () => {
	it("fields：/tod 面 + 管理员端点补结构化枚举（值 + 色值全等）", async () => {
		await withActServer(base, async () => {
			const r = await callAct({ action: "schema", schemaAction: "fields" });
			expect(r.ok).toBe(true);
			expect(r.count).toBe(2);
			expect(r.choicesSource).toBe("issue-setting");
			const fields = r.fields as {
				name: string;
				shape: string;
				choices: { value: string; color: string | null }[] | null;
			}[];
			const type = fields.find((f) => f.name === "Type");
			expect(type?.shape).toBe("scalar");
			expect(type?.choices).toEqual([
				{ value: "Bug", color: "#F64E60" },
				{ value: "Task", color: "#8950FC" },
			]);
			const assignees = fields.find((f) => f.name === "Assignees");
			expect(assignees?.shape).toBe("array");
			expect(assignees?.choices).toBeNull();
			expect((r.enrichment as Record<string, unknown>).diagnosis).toBe("ok");
		});
	});

	it("fields：/settings 403 ⇒ 主数据照发 + 枚举从文案解析 + enrichment='forbidden'（不是失败）", async () => {
		await withActServer({ ...base, settingsStatus: 403 }, async () => {
			const r = await callAct({ action: "schema", schemaAction: "fields" });
			// 主数据不受无权限影响：字段面仍然完整可用
			expect(r.ok).toBe(true);
			expect(r.count).toBe(2);
			// 结构化色值拿不到 ⇒ 降级为文案解析（如实标 provenance，不冒充管理员视图）
			expect(r.choicesSource).toBe("description");
			const fields = r.fields as {
				name: string;
				choices: { value: string; color: string | null }[] | null;
			}[];
			const type = fields.find((f) => f.name === "Type");
			expect(type?.choices).toEqual([
				{ value: "Bug", color: null },
				{ value: "Task", color: null },
			]);
			// Assignees 是非枚举字段 ⇒ 仍为 null（不臆造枚举）
			expect(fields.find((f) => f.name === "Assignees")?.choices).toBeNull();
			expect((r.enrichment as Record<string, unknown>).diagnosis).toBe("forbidden");
			expect((r.enrichment as Record<string, unknown>).httpStatus).toBe(403);
		});
	});

	it("links：/tod/get-valid-issue-links 的名字清单原样返回（无 id 不臆造）", async () => {
		await withActServer(
			{ ...base, validIssueLinks: ["Sub Issues", "Parent Issue", "Related", "Blocks"] },
			async () => {
				const r = await callAct({ action: "schema", schemaAction: "links" });
				expect(r.ok).toBe(true);
				expect(r.count).toBe(4);
				expect(r.links).toEqual(["Sub Issues", "Parent Issue", "Related", "Blocks"]);
			}
		);
	});
});

describe("#73 查询 DSL 与提交规范自省", () => {
	it("query：默认按 maxChars 截断，totalChars/returnedChars/truncated 三者自洽", async () => {
		const doc = "A".repeat(10000);
		await withActServer({ ...base, queryDescription: doc }, async () => {
			const r = await callAct({ action: "schema", schemaAction: "query", maxChars: 100 });
			expect(r.totalChars).toBe(10000);
			expect(r.returnedChars).toBe(100);
			expect(r.truncated).toBe(true);
			expect(String(r.text).length).toBe(100);
		});
	});

	it("commit-rules：未配置 ⇒ applies:false（null 不是空要求）", async () => {
		await withActServer({ ...base, commitRequirement: null }, async () => {
			const r = await callAct({
				action: "schema",
				schemaAction: "commit-rules",
				project: PROJECT,
				branch: "main",
			});
			expect(r.ok).toBe(true);
			expect(r.applies).toBe(false);
			expect(r.requirement).toBeNull();
			expect(r.branch).toBe("main");
		});
	});

	it("commit-rules：有要求时原样带回（含目标 project/branch 回显）", async () => {
		await withActServer(
			{ ...base, commitRequirement: "Commit messages should match Java regex: ^(feat|fix): .*" },
			async () => {
				const r = await callAct({
					action: "schema",
					schemaAction: "commit-rules",
					project: PROJECT,
					branch: "release",
				});
				expect(r.applies).toBe(true);
				expect(String(r.requirement)).toContain("^(feat|fix): .*");
				expect(r.project).toBe(PROJECT);
				expect(r.branch).toBe("release");
			}
		);
	});
});

describe("#73 权限分层：无权限(403) ≠ 端点不存在(404)", () => {
	it("issue-settings 可读时给出 stateSpecs 与结构化 choice 池", async () => {
		await withActServer({ ...base, stateSpecs: ["Open", "In Progress", "Closed"] }, async () => {
			const r = await callAct({ action: "schema", schemaAction: "issue-settings" });
			expect(r.ok).toBe(true);
			expect(r.stateSpecs).toEqual(["Open", "In Progress", "Closed"]);
			const specs = r.fieldSpecs as { name: string; choices: { value: string }[] }[];
			expect(specs.find((s) => s.name === "Type")?.choices.map((c) => c.value)).toEqual([
				"Bug",
				"Task",
			]);
		});
	});

	it("403 ⇒ forbidden；404 ⇒ not-found（两次运行必须给出**不同**结论）", async () => {
		await withActServer({ ...base, settingsStatus: 403 }, async () => {
			const r = await callAct({ action: "schema", schemaAction: "issue-settings" });
			expect(r.ok).toBe(false);
			expect(r.diagnosis).toBe("forbidden");
			expect(r.httpStatus).toBe(403);
			// 「无权限」不是错误信封，调用方不会把它当异常重试
			expect(r.status).toBeUndefined();
		});
		await withActServer({ ...base, missingRoutes: ["settings"] }, async () => {
			const r = await callAct({ action: "schema", schemaAction: "issue-settings" });
			expect(r.ok).toBe(false);
			expect(r.diagnosis).toBe("not-found");
			expect(r.httpStatus).toBe(404);
		});
	});

	it("all：探测矩阵逐端点落 diagnosis（settings 403 时 tod 仍 ok）", async () => {
		await withActServer(
			{
				...base,
				settingsStatus: 403,
				validIssueLinks: ["Sub Issues", "Related"],
				commitRequirement: "regex",
			},
			async () => {
				const r = await callAct({
					action: "schema",
					schemaAction: "all",
					project: PROJECT,
					branch: "main",
				});
				const matrix = r.matrix as { label: string; diagnosis: string }[];
				const byLabel = Object.fromEntries(matrix.map((m) => [m.label, m.diagnosis]));
				expect(byLabel["tod/get-valid-issue-fields"]).toBe("ok");
				expect(byLabel["tod/get-valid-issue-links"]).toBe("ok");
				expect(byLabel["tod/get-issue-query-description"]).toBe("ok");
				expect(byLabel["settings/issue"]).toBe("forbidden");
				const sections = r.sections as Record<string, { ok: boolean }>;
				expect(sections.fields.ok).toBe(true);
				expect(sections["issue-settings"].ok).toBe(false);
			}
		);
	});
});
