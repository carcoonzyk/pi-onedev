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
