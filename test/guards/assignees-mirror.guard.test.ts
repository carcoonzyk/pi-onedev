/**
 * 守卫：`onedev_issue get` **顶层 assignees 镜像已删除**（pi-onedev#216 ①；判据 = `pi-onedev#206`
 * resolution 13562 §1「双表示字段 ⇒ 删除镜像，唯一事实源 = `fields.Assignees`」）。
 *
 * ---------------------------------------------------------------------------
 * 病史（决策票 #206 的一手证据 comment 13547）
 * ---------------------------------------------------------------------------
 * 同一次 `get` 里同一事实有两处表示，其中一处**恒空**：顶层 `assignees: null`，而
 * `fields.Assignees: ["carcoonzyk"]` 有值。模型读到 `assignees: null` 会以为没人认领而去
 * `claim`，撞 `already-yours` —— 错误输入直接诱发错误动作。这正是不该留的形态。
 *
 * 于是判据只有三条，全部落在**输出面的事实**上（不是"源码里没有这个字符串"）：
 *  1. `get` 任何字段族档位（含 `include:["all"]` / `verbose:true`）都不出现顶层 `assignees` 键；
 *  2. 唯一事实源 `fields.Assignees` 仍在（**不是**靠删字段换绿：删掉镜像以后必须还能读到认领人）；
 *  3. `MINIMAL_KEYS`（投影白名单的真相源）里没有 `assignees` —— 这条把"从 payload 删了但白名单
 *     还留着"的半拆形态也挡住（下一个改动者照 MINIMAL_KEYS 补回一行即可复原镜像）。
 *
 * 反向证据在 `test/guards/output-projection.guard.test.ts`（最小集 key 集合精确等于
 * `MINIMAL_KEYS`）：把 `assignees` 补回投影，那里也会红 —— 同一条事实两处守卫，不给单点绕过。
 */
import { describe, expect, it } from "vitest";

import { briefIssue } from "../../dist/format.js";
import { MINIMAL_KEYS } from "../../dist/issues/project.js";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const REF = `${PROJECT}#11`;
/** 认领人只存在于**字段面**（`GET /issues/{id}/fields` 的 Assignees）。 */
const ASSIGNEES = ["carol"];

interface ToolDef {
	name?: string;
	/** `onedev_frontier` 的精确输出 schema（声明面判据要用它）。 */
	outputSchema?: {
		properties?: Record<string, { items?: { properties?: Record<string, unknown> } }>;
	};
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

/** 按名字取注册面定义（`#201` 回修 B3：判据要同时看 `onedev_issue` 与 `onedev_frontier`）。 */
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

function loadIssueTool(): ToolDef {
	return loadTool("onedev_issue");
}

function world(): { issues: FakeIssue[] } {
	return {
		issues: [
			{
				id: 1002,
				number: 11,
				title: "child",
				state: "Open",
				projectPath: PROJECT,
				// 字段面是**唯一**的认领人真相源。
				fieldValues: { Assignees: ASSIGNEES },
			},
		],
	};
}

async function withServer<T>(fn: (tool: ToolDef, srv: FakeIssueServer) => Promise<T>): Promise<T> {
	const srv = await startFakeIssueServer(world());
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(loadIssueTool(), srv);
	} finally {
		await srv.stop();
	}
}

async function get(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", { action: "get", ref: REF, ...params });
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

describe("guard: get 顶层 assignees 镜像已删除（#216 ①）", () => {
	it("默认档位：顶层**没有** assignees 键，唯一事实源 fields.Assignees 有值", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, {});
			expect(
				Object.hasOwn(payload, "assignees"),
				`get 的默认输出仍有顶层 assignees 镜像（实际 keys=${Object.keys(payload).sort().join(",")}）`
			).toBe(false);
			expect(payload.fields).toEqual({ Assignees: ASSIGNEES });
		});
	});

	it('include:["all"] 与 verbose:true 两个全量档位都没有顶层 assignees（不是只删了默认档）', async () => {
		await withServer(async (tool) => {
			for (const params of [{ include: ["all"] }, { verbose: true }] as const) {
				const payload = await get(tool, params);
				expect(
					Object.hasOwn(payload, "assignees"),
					`档位 ${JSON.stringify(params)} 仍有顶层 assignees`
				).toBe(false);
				// 反向：全量档位里字段族真的带出来（否则"没有 assignees"可能只是字段族整体缺席）
				expect(payload.fields).toEqual({ Assignees: ASSIGNEES });
			}
		});
	});

	it("每一个 include 组合都不出现顶层 assignees（全域扫描，无 break / 无前 N）", async () => {
		await withServer(async (tool) => {
			const FAMILIES = ["description", "fields", "counts", "comments", "links", "tree", "hygiene"];
			const hits: string[] = [];
			for (let mask = 0; mask < 2 ** FAMILIES.length; mask += 1) {
				const include = FAMILIES.filter((_, idx) => (mask & (1 << idx)) !== 0);
				const payload = await get(tool, { include });
				if (Object.hasOwn(payload, "assignees")) hits.push(`include=${JSON.stringify(include)}`);
			}
			expect(hits, "以下 include 组合仍带顶层 assignees 镜像").toEqual([]);
		});
	});

	it("MINIMAL_KEYS（投影白名单真相源）里没有 assignees —— 防「删了 payload 却留着白名单」", () => {
		expect(MINIMAL_KEYS as readonly string[]).not.toContain("assignees");
	});

	it("负控：把 assignees 塞回 payload ⇒ 上面的「没有这个键」断言必须爆红（不是恒绿）", async () => {
		await withServer(async (tool) => {
			const payload = await get(tool, {});
			const mutated = { ...payload, assignees: null };
			expect(() => expect(Object.hasOwn(mutated, "assignees")).toBe(false)).toThrow();
			// 同一断言对真 payload 通过 —— 不是"永远抛错"的假守卫
			expect(() => expect(Object.hasOwn(payload, "assignees")).toBe(false)).not.toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// pi-onedev#201 全景审查 B3：镜像不只在 get —— list / search / frontier 行同样带它
// ---------------------------------------------------------------------------
//
// 病史：`#216` 按 #206 §1 的字面只删了 `get` 的**顶层**镜像。但同一份 `IssueBrief` 还投影到
// 三处：`list` / `search` 行（`briefIssue` 不传认领人 ⇒ **恒 null**）、`frontier` 行
// （`ready.ts` 曾从 wire 归一 ⇒ **恒 []**，因为查询本身就是 `assignees is empty`）。
// 于是"同一事实两处表示、其中一处永远不可信"在列表面上原样存活：`onedev_issue action=list`
// 里认领人非空的票 ⇒ 行内 `assignees:null`，而 `get` 的 `fields.Assignees:["carol"]` 有值。
//
// 判据（三条，全部落在**输出面的事实**上）：
//  1. 投影层唯一化：`briefIssue()` 对**带认领人的 wire** 也不产出 `assignees` 键（list/search/
//     frontier 三面共用它 ⇒ 一处删净三面同时干净）；
//  2. 真实输出面：`onedev_issue list` / `search` 的行里没有 `assignees` 键（穿过注册面 + 真 HTTP）；
//  3. 声明面：`onedev_frontier` 的 `outputSchema.issues.items.properties` 不再声明 `assignees`
//     （否则模型仍会按 schema 期待这个字段）。
// 反向证据：把任一处塞回去 ⇒ 对应用例点名爆红（见每条负控）。

/**
 * 带认领人的 wire（字段面有值，投影面不该有镜像）。
 *
 * 注意 `Issue`（`src/types.ts`）**本来就没有** `assignees` 字段 —— 这本身就是 B3 的一半事实：
 * 那个镜像值过去只在 ready.ts 里靠 `(wire as {assignees?: unknown})` 现场读出来。
 * 故夹具保持字面量类型，只在调用处一次性收窄（不在夹具上假装 wire 有该字段）。
 */
const WIRE_WITH_ASSIGNEES = {
	id: 1002,
	number: 11,
	title: "child",
	state: "Open",
	submitDate: "2026-01-01",
	assignees: ASSIGNEES,
};

/** 行里带 `assignees` 镜像的行（判据本体：真实行与变异行共用同一份实现）。 */
function rowsWithAssignees(rows: readonly Record<string, unknown>[]): string[] {
	return rows
		.filter((row) => Object.hasOwn(row, "assignees"))
		.map((row) => String(row.urlHint ?? row.number));
}

async function call(
	tool: ToolDef,
	params: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const res = await tool.execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

describe("guard: list / search / frontier 行都不再带 assignees 镜像（#201 回修 B3）", () => {
	it("投影层唯一化：briefIssue 对带认领人的 wire 也不产出 assignees 键", () => {
		const row = briefIssue(WIRE_WITH_ASSIGNEES as unknown as Parameters<typeof briefIssue>[0]);
		expect(
			Object.hasOwn(row, "assignees"),
			`IssueBrief 仍有 assignees 镜像（keys=${Object.keys(row).sort().join(",")}）`
		).toBe(false);
		// 反向：wire 上的认领人确实存在（否则"没有镜像"可能只是输入本来就没有）
		expect(WIRE_WITH_ASSIGNEES.assignees).toEqual(ASSIGNEES);
	});

	it("list 行没有 assignees 键（真 HTTP + 注册面，不是 grep 源码）", async () => {
		await withServer(async () => {
			const payload = await call(loadIssueTool(), { action: "list", project: PROJECT });
			const rows = payload.issues as Record<string, unknown>[];
			expect(rows.length, "list 没回行 ⇒ 这条判据没跑到输出面").toBeGreaterThan(0);
			expect(rowsWithAssignees(rows), "这些 list 行仍带 assignees 镜像").toEqual([]);
		});
	});

	it("search 行同样没有 assignees 键（与 list 同一条读路径）", async () => {
		await withServer(async () => {
			const payload = await call(loadIssueTool(), {
				action: "search",
				project: PROJECT,
				query: '"State" is "Open"',
			});
			const rows = payload.issues as Record<string, unknown>[];
			expect(rows.length).toBeGreaterThan(0);
			expect(rowsWithAssignees(rows), "这些 search 行仍带 assignees 镜像").toEqual([]);
		});
	});

	it("frontier 的 outputSchema 行不再声明 assignees（声明面）", () => {
		const def = loadTool("onedev_frontier");
		const props = def.outputSchema?.properties?.issues?.items?.properties;
		expect(props, "onedev_frontier 缺 outputSchema.issues.items.properties").toBeDefined();
		expect(
			Object.hasOwn(props ?? {}, "assignees"),
			`frontier 行 schema 仍声明 assignees（keys=${Object.keys(props ?? {})
				.sort()
				.join(",")}）`
		).toBe(false);
		// 反向：schema 真的列了行字段（否则"没有 assignees"可能只是 items 是空的）
		expect(Object.keys(props ?? {})).toEqual(
			expect.arrayContaining(["project", "id", "number", "title", "state", "submitDate", "urlHint"])
		);
	});

	it("负控：把 assignees 塞回行 / schema ⇒ 上面两条判据各自点名爆红", async () => {
		await withServer(async () => {
			const payload = await call(loadIssueTool(), { action: "list", project: PROJECT });
			const rows = payload.issues as Record<string, unknown>[];
			const mutated = rows.map((row) => ({ ...row, assignees: null }));
			// 同一实现：真实行 → []；塞回去的行 → 全部点名（不是恒绿）。
			expect(rowsWithAssignees(mutated)).toEqual(rows.map((row) => String(row.urlHint)));
		});
		const def = loadTool("onedev_frontier");
		const props = def.outputSchema?.properties?.issues?.items?.properties ?? {};
		expect(() =>
			expect(Object.hasOwn({ ...props, assignees: {} }, "assignees")).toBe(false)
		).toThrow();
		expect(() => expect(Object.hasOwn(props, "assignees")).toBe(false)).not.toThrow();
	});
});
