/**
 * 守卫：工单模板骨架与变量填充（pi-onedev#81）。
 *
 * ---------------------------------------------------------------------------
 * 能力边界（本守卫要先钉死的"不是什么"）
 * ---------------------------------------------------------------------------
 * 服务端确有 `IssueTemplate` 模型（`GlobalIssueSetting.issueTemplates`），但本实例的
 * `~api` 面上**没有任何端点把模板读出来**。所以"按 Type 自省服务端模板"这条路在协议层
 * 不存在，本票落地的是**插件侧内置模板**（wayfinder 五段式地图 + research/task 票面骨架）
 * 与变量填充。这条边界本身也是判据的一部分：`action:"template"` 必须**零 HTTP**
 * （一旦有人偷偷加一次"探测模板"的请求，轴 1 立刻爆红）。
 *
 * ## 验收轴
 *   1. `template` 动作零 HTTP：不带 kind ⇒ 返回模板目录（自省），带 kind ⇒ 返回渲染结果；
 *   2. 骨架形状：`## ` 标题序列**逐项全等**（不是 contains —— contains 允许少段/乱序）；
 *   3. 变量填充：填进去的值逐字出现在对应段、未填的可选变量留下可见 TODO 占位、
 *      `provided` / `missing` 清单精确；
 *   4. 三个静默陷阱响亮失败：未知 kind / 未知变量名 / 必填缺失（都点名合法清单）；
 *   5. 开单缺省正文自动回填：`create` 只给 `templateKind` ⇒ 服务端收到的 description
 *      与渲染结果**逐字相等**（判据钉在 POST 体上，不是"函数里有这个分支"）；
 *   6. 互斥与参数作用域：`description`+`templateKind` 同传、`templateVars` 无 kind
 *      ⇒ VALIDATION 且**零工单零请求**；
 *   7. 负控：从真实注册面删掉 `templateKind` ⇒ golden 快照差异**点名那个参数**。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { startFakeIssueServer } from "../support/fake-issue-server.js";
import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
} from "../support/tool-surface-snapshot.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

// ---------------------------------------------------------------------------
// 注册面夹具
// ---------------------------------------------------------------------------

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ type: string; text: string }] }>;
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
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def) throw new Error("onedev_issue not registered");
	return def;
}

function parseText(res: { content: [{ text: string }] }): Record<string, unknown> {
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** 渲染结果里的全部二级标题（顺序即契约）。 */
function headings(markdown: string): string[] {
	return markdown
		.split("\n")
		.filter((l) => l.startsWith("## "))
		.map((l) => l.slice(3).trim());
}

const MAP_HEADINGS = [
	"Destination",
	"Notes",
	"Decisions so far",
	"Not yet specified",
	"Out of scope",
];

// ---------------------------------------------------------------------------
// 轴 1 / 2 / 3：渲染（零 HTTP）
// ---------------------------------------------------------------------------

describe("guard: onedev_issue action=template 内置模板（pi-onedev#81）", () => {
	it("轴1 · 不带 templateKind ⇒ 返回模板目录（自省），且零 HTTP / 零凭据", async () => {
		const mock = await startFakeIssueServer({ issues: [] });
		const savedServer = process.env.PI_ONEDEV_SERVER;
		const savedToken = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_SERVER = mock.base;
		process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
		try {
			const payload = parseText(await loadIssueTool().execute("t1", { action: "template" }));
			const templates = payload.templates as { kind: string; body: string }[];
			expect(templates.map((t) => t.kind)).toEqual(["map", "research", "task"]);
			// 目录里给出的骨架就是真骨架（不是空壳文案）
			expect(headings(templates[0].body)).toEqual(MAP_HEADINGS);
			// 零 HTTP：整个目录是本地常量
			expect(mock.requests).toHaveLength(0);
		} finally {
			await mock.stop();
			if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
			else process.env.PI_ONEDEV_SERVER = savedServer;
			if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
			else process.env.PI_ONEDEV_TOKEN = savedToken;
		}
	});

	it("轴2 · map 骨架 = wayfinder 五段式，标题序列逐项全等（不是 contains）", async () => {
		const res = parseText(
			await loadIssueTool().execute("t2", {
				action: "template",
				templateKind: "map",
				templateVars: { destination: "把 issue 域收敛到无旁路可用" },
			})
		);
		const body = String(res.body);
		expect(headings(body)).toEqual(MAP_HEADINGS);
		// Destination 段直接就是填进去的那句话（逐字，且紧跟该标题）
		expect(body).toContain("## Destination\n\n把 issue 域收敛到无旁路可用");
		// 未填的可选变量留下**可见**占位，而不是空白
		expect(res.missing).toEqual(["notes", "notYetSpecified", "outOfScope"]);
		for (const name of ["notes", "notYetSpecified", "outOfScope"])
			expect(body).toContain(`<!-- TODO(${name}) -->`);
		// 渲染后不得残留任何 {{…}} 占位（防空模板/漏声明的变量）
		expect(body.includes("{{")).toBe(false);
	});

	it("轴2b · research / task 两类票面骨架的标题序列逐项全等", async () => {
		const research = parseText(
			await loadIssueTool().execute("t3", {
				action: "template",
				templateKind: "research",
				templateVars: { question: "OneDev 的 ~api 有没有 issue 模板端点？" },
			})
		);
		expect(headings(String(research.body))).toEqual(["Question", "Findings"]);
		expect(String(research.body)).toContain(
			"## Question\n\nOneDev 的 ~api 有没有 issue 模板端点？"
		);

		const task = parseText(
			await loadIssueTool().execute("t4", {
				action: "template",
				templateKind: "task",
				templateVars: { question: "把服务端模板端点探测清楚" },
			})
		);
		expect(headings(String(task.body))).toEqual(["Question", "Work", "Done when"]);
	});

	it("轴3 · 变量填充：provided / missing 清单精确，填了的值逐字进入正文", async () => {
		const res = parseText(
			await loadIssueTool().execute("t5", {
				action: "template",
				templateKind: "map",
				templateVars: {
					destination: "DEST-占位",
					notes: "NOTES-占位",
					notYetSpecified: "FOG-占位",
					outOfScope: "OOS-占位",
				},
			})
		);
		expect(res.provided).toEqual(["destination", "notes", "notYetSpecified", "outOfScope"]);
		expect(res.missing).toEqual([]);
		const body = String(res.body);
		for (const marker of ["DEST-占位", "NOTES-占位", "FOG-占位", "OOS-占位"])
			expect(body).toContain(marker);
		expect(body.includes("TODO(")).toBe(false);
	});

	it("轴4 · 未知 kind / 未知变量名 / 必填缺失 ⇒ VALIDATION 且点名合法清单", async () => {
		const tool = loadIssueTool();
		const unknownKind = parseText(
			await tool.execute("t6", { action: "template", templateKind: "wayfinder" })
		);
		expect(unknownKind.status).toBe("error");
		expect(String(unknownKind.code)).toBe("VALIDATION");
		expect(String(unknownKind.message)).toContain("map | research | task");

		const unknownVar = parseText(
			await tool.execute("t7", {
				action: "template",
				templateKind: "map",
				templateVars: { destination: "x", note: "拼错的变量名" },
			})
		);
		expect(unknownVar.status).toBe("error");
		expect(String(unknownVar.code)).toBe("VALIDATION");
		expect(String(unknownVar.message)).toContain('"note"');
		expect(String(unknownVar.message)).toContain(
			"destination | notes | notYetSpecified | outOfScope"
		);

		const missingRequired = parseText(
			await tool.execute("t8", { action: "template", templateKind: "map", templateVars: {} })
		);
		expect(missingRequired.status).toBe("error");
		expect(String(missingRequired.code)).toBe("VALIDATION");
		expect(String(missingRequired.message)).toContain("destination");
	});
});

// ---------------------------------------------------------------------------
// 轴 5 / 6：create 的自动回填与互斥（判据钉在 POST 体上）
// ---------------------------------------------------------------------------

describe("guard: create 的模板自动回填（pi-onedev#81 验收轴「缺省描述自动回填」）", () => {
	it("轴5 · 只给 templateKind ⇒ 服务端收到的 description 与渲染结果逐字相等", async () => {
		const mock = await startFakeIssueServer({
			issues: [],
			projectIds: { "demo/proj": 7 },
		});
		const savedServer = process.env.PI_ONEDEV_SERVER;
		const savedToken = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_SERVER = mock.base;
		process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
		try {
			const rendered = parseText(
				await loadIssueTool().execute("t9", {
					action: "template",
					templateKind: "map",
					templateVars: { destination: "自动回填的 Destination" },
				})
			);
			const payload = parseText(
				await loadIssueTool().execute("t10", {
					action: "create",
					project: "demo/proj",
					title: "[wayfinder:map] 自动回填测试",
					templateKind: "map",
					templateVars: { destination: "自动回填的 Destination" },
				})
			);
			expect(payload.templateKind).toBe("map");
			expect(mock.creates).toHaveLength(1);
			// 服务端真实收到的正文 == 渲染结果（逐字；不是"约等于"也不是 undefined）
			expect(mock.creates[0].description).toBe(rendered.body);
			expect(headings(String(mock.creates[0].description))).toEqual(MAP_HEADINGS);
		} finally {
			await mock.stop();
			if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
			else process.env.PI_ONEDEV_SERVER = savedServer;
			if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
			else process.env.PI_ONEDEV_TOKEN = savedToken;
		}
	});

	it("轴6 · description 与 templateKind 同传 / templateVars 无 kind ⇒ VALIDATION 且零工单零请求", async () => {
		const mock = await startFakeIssueServer({ issues: [], projectIds: { "demo/proj": 7 } });
		const savedServer = process.env.PI_ONEDEV_SERVER;
		const savedToken = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_SERVER = mock.base;
		process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
		try {
			const both = parseText(
				await loadIssueTool().execute("t11", {
					action: "create",
					project: "demo/proj",
					title: "歧义",
					description: "我的整篇正文",
					templateKind: "map",
					templateVars: { destination: "x" },
				})
			);
			expect(both.status).toBe("error");
			expect(String(both.code)).toBe("VALIDATION");
			expect(String(both.message)).toContain("templateKind");

			const varsOnly = parseText(
				await loadIssueTool().execute("t12", {
					action: "create",
					project: "demo/proj",
					title: "变量无模板",
					templateVars: { destination: "x" },
				})
			);
			expect(varsOnly.status).toBe("error");
			expect(String(varsOnly.code)).toBe("VALIDATION");
			expect(String(varsOnly.message)).toContain("templateVars");

			// 零工单（一次 POST /issues 都没有）且零请求（两条校验都在项目解析之前）
			expect(mock.creates).toHaveLength(0);
			expect(mock.requests).toHaveLength(0);
		} finally {
			await mock.stop();
			if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
			else process.env.PI_ONEDEV_SERVER = savedServer;
			if (savedToken === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
			else process.env.PI_ONEDEV_TOKEN = savedToken;
		}
	});
});

// ---------------------------------------------------------------------------
// 轴 7：负控——golden 快照必须点名被摘掉的参数
// ---------------------------------------------------------------------------

const golden = parseGoldenSnapshot(
	readFileSync(new URL("../support/tool-surface-golden.json", import.meta.url), "utf8"),
	"test/support/tool-surface-golden.json"
);

describe("guard: 模板能力不可达的负控（pi-onedev#81 轴7）", () => {
	it("轴7 · 从真实注册面删掉 templateKind ⇒ golden 差异点名 tools[0].parameters.properties.templateKind", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		const stripped: ToolSurfaceSnapshot = structuredClone(actual);
		const props = stripped.tools[0].parameters.properties as Record<string, unknown>;
		expect(Object.hasOwn(props, "templateKind"), "onedev_issue 的 params 里没有 templateKind").toBe(
			true
		);
		Reflect.deleteProperty(props, "templateKind");
		const diff = diffToolSurfaceSnapshot(stripped, golden);
		expect(diff.length, "删掉 templateKind 后 golden 快照竟无差异").toBeGreaterThan(0);
		expect(
			diff.some((d) => d.startsWith("tools[0].parameters.properties.templateKind")),
			`差异未点名 templateKind（实际：${JSON.stringify(diff)}）`
		).toBe(true);
	});

	it("轴7b · templateKind 的 schema 是 map|research|task 三值枚举（不是自由字符串）", async () => {
		const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
		const prop = (actual.tools[0].parameters.properties as Record<string, unknown>)
			.templateKind as { anyOf?: { const?: string }[] };
		expect(Array.isArray(prop.anyOf)).toBe(true);
		expect((prop.anyOf ?? []).map((b) => b.const).sort()).toEqual(["map", "research", "task"]);
	});
});
