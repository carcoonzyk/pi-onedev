/**
 * 守卫：`onedev_frontier`（原 `onedev_ready`，pi-onedev#214 硬改名）的阻塞轴必须是
 * **服务端谓词**、**恒开**、且**缺 spec 时响亮失败**
 * （pi-onedev#72；契约取代 `pi-onedev#82` 的 `blockingSpecIds` 必填断言）。
 *
 * ---------------------------------------------------------------------------
 * 要拦的到底是什么形态
 * ---------------------------------------------------------------------------
 * `#82` 治的是「忘传参数 ⇒ 静默跳过过滤 ⇒ 未过滤集合仍叫 frontier」。它用「必填」把这个
 * 错误从运行时提前到编译期；`#72` 把它**结构性消掉**：过滤由服务端谓词执行且**恒开**，
 * 于是"忘传"这个动作在物理上不存在（默认名 `["Blocked By"]` 由 `#97` 在实例侧补齐，
 * 方向语义 = 入边：别人阻塞我）。裁定见 `#72` 评论 5978。
 *
 * 因此要拦的形态换了三张脸：
 *   1. 悄悄退回逐候选 `GET /issues/{id}/links` + `GET /issues/{id}`（N+1 复活）；
 *   2. 悄悄退回「不过滤」（`[]` 这种显式关闭口子，或把谓词整条摘掉）；
 *   3. 实例缺该 link spec 名时**静默返回未过滤集合**（DSL 会 406 / live 实测 500
 *      `Link spec not found: <name>`）——这是最贵的一种失败：它长得像正常前沿。
 *
 * ---------------------------------------------------------------------------
 * 判据轴（每条都点名，不退化成 `is_err()` / `len()`）
 * ---------------------------------------------------------------------------
 *  A. 请求面 `requestProblems()`：默认调用 ⇒ 恰好 1 次 `GET /issues`，零 `/links`、
 *     零 `/issues/{id}`、零 `/fields`。这是用**计数器**判，不是"变快了"。
 *  B. 集合等价 `equivalenceProblems()`：下推结果与旧「逐候选扫边」算法（`ready-world.ts`
 *     里独立复刻的 oracle）**逐 id 相等**；且被阻塞票不在、未阻塞票在（防空集恒真）。
 *  C. 方向反证：把名字换成 `"Blocks"`（**出边**）⇒ 必须点名差异 id —— source 侧
 *     （我阻塞别人）绝不许被踢出前沿（`#2` 回归）。
 *  D. 缺 spec `missingSpecProblems()`：不存在的名字 ⇒ 结构化错误点名叫缺哪个 +
 *     指路 `~administration/settings/issue-links`；**不得**返回未过滤集合。
 *  E. 值域：`[]` / 非数组 / 空串元素 ⇒ `VALIDATION` + **零 HTTP**（`[]` 不再能表达
 *     "关闭过滤"；它等价于静默降级那条老路）。
 *  F. 结构存在性哨兵：返回体与注册面 schema 里都不许再出现 `blockingSpecIds` /
 *     `blockingFilterApplied`（两个真相源正是 `#93`/`#100` 在治的病）。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "../support/fake-issues-server.js";
import type { EvalIssue, EvalLink } from "../support/issue-query-eval.js";
import {
	PROJECT,
	localFrontierIds,
	makeWorld,
	openIncomingBlockerIds,
	setDiff,
	sortedIds,
} from "../support/ready-world.js";
import { collectToolSurface } from "../support/tool-surface-snapshot.js";

const readyUrl = new URL("../../dist/ready.js", import.meta.url).pathname;
const { readyIssues, DEFAULT_READY_BLOCKING_LINK_NAMES, wrapBlockingPushdownFailure } =
	await import(readyUrl);
const clientUrl = new URL("../../dist/client.js", import.meta.url).pathname;
const { OneDevError } = await import(clientUrl);
const errorsUrl = new URL("../../dist/errors.js", import.meta.url).pathname;
const { errorEnvelope } = await import(errorsUrl);

const surface = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
const readyTool = surface.tools.find((t) => t.name === "onedev_frontier");

type ReadyResult = import("../../dist/ready.js").ReadyResult;

const MAP_REF = `${PROJECT}#84`;
const MAP_ID = 1;
/** `#97` 给 spec 3 补的 opposite 名 = **入边**那一侧。 */
const BLOCKED_BY = "Blocked By";

interface World {
	issues: EvalIssue[];
	links: EvalLink[];
}

/** 跑一次调用，把「成功值 / 抛出值」都收下来（缺 spec 路径必须是被抛出的那一侧）。 */
async function capture<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
	try {
		return { value: await fn() };
	} catch (err) {
		return { error: err };
	}
}

// ---------------------------------------------------------------------------
// A. 请求面判据
// ---------------------------------------------------------------------------

interface Req {
	path: string;
}

/**
 * 请求面判据的唯一真相源：空数组 = 合规，否则**点名违规路径**。
 * 每条违规都是"能编译的变异"能造出来的形态（见下方反证）。
 */
function requestProblems(requests: readonly Req[]): string[] {
	const problems: string[] = [];
	const listCount = requests.filter((r) => r.path === "/~api/issues").length;
	if (listCount === 0) problems.push("no-list-request");
	// pi-onedev#221：地图锚定路径固定 2 条 list —— 前沿 query + 容器探测 query。
	// 判据仍是「**常量**，与票数无关」（per-candidate 扫边的退化由下面三条路径判死）。
	if (listCount > 2) problems.push(`list-requests=${listCount}`);
	if (requests.some((r) => /^\/~api\/issues\/\d+\/links$/.test(r.path)))
		problems.push("per-candidate-link-scan");
	if (requests.some((r) => /^\/~api\/issues\/\d+$/.test(r.path)))
		problems.push("per-issue-neighbour-fetch");
	if (requests.some((r) => /^\/~api\/issues\/\d+\/fields$/.test(r.path)))
		problems.push("per-issue-fields-fetch");
	if (requests.length !== 2) problems.push(`total-requests=${requests.length}`);
	return problems;
}

// ---------------------------------------------------------------------------
// B. 集合等价判据（旧算法 = 本地 oracle，两条独立真相源逐 id 比对）
// ---------------------------------------------------------------------------

/** 旧算法（`#82`/`#96`）的完整复刻，定义在 support 里（与行为测试共用同一份 oracle）。 */
const localFrontier = (world: World, opts: { mapId?: number }): number[] =>
	localFrontierIds(world, { projectPath: PROJECT, ...opts });

function equivalenceProblems(pushdown: readonly number[], oracle: readonly number[]): string[] {
	const diff = setDiff(pushdown, oracle);
	const problems: string[] = [];
	if (diff.onlyA.length > 0) problems.push(`pushdown-extra:${diff.onlyA.join(",")}`);
	if (diff.onlyB.length > 0) problems.push(`pushdown-missing:${diff.onlyB.join(",")}`);
	return problems;
}

/**
 * 阻塞夹具：`#85`(50) 被**开放**的 `#130`(60) 阻塞；`#86`(51) 的入边邻居 `#131`(61) 已关闭
 * ⇒ 不阻塞；`#86` 自己还作为 source 阻塞了别的项目的 `#132`(62) ⇒ 方向性上也不得被踢出。
 */
function blockedWorld(): World {
	const issues: EvalIssue[] = [
		{ id: 1, number: 84, title: "[wayfinder:map] demo map", state: "Open", projectPath: PROJECT },
		{ id: 50, number: 85, title: "child blocked by open", state: "Open", projectPath: PROJECT },
		{ id: 51, number: 86, title: "child blocked by closed", state: "Open", projectPath: PROJECT },
		{
			id: 52,
			number: 87,
			title: "child assigned",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["bob"],
		},
		{ id: 53, number: 88, title: "child closed", state: "Closed", projectPath: PROJECT },
		{ id: 60, number: 130, title: "open blocker", state: "Open", projectPath: PROJECT },
		{ id: 61, number: 131, title: "closed blocker", state: "Closed", projectPath: PROJECT },
		{ id: 62, number: 132, title: "blocked elsewhere", state: "Open", projectPath: "other" },
	];
	const links: EvalLink[] = [
		{ id: 1, sourceId: 1, targetId: 50, specId: 1 },
		{ id: 2, sourceId: 1, targetId: 51, specId: 1 },
		{ id: 3, sourceId: 1, targetId: 52, specId: 1 },
		{ id: 4, sourceId: 1, targetId: 53, specId: 1 },
		{ id: 5, sourceId: 60, targetId: 50, specId: 3 }, // 入边：open ⇒ #85 不可认领
		{ id: 6, sourceId: 61, targetId: 51, specId: 3 }, // 入边：closed ⇒ 不阻断
		{ id: 7, sourceId: 51, targetId: 62, specId: 3 }, // 出边：我阻塞别人 ⇒ 不影响自身
	];
	return { issues, links };
}

// ---------------------------------------------------------------------------
// D. 缺 spec 判据
// ---------------------------------------------------------------------------

/** 空数组 = 合规；否则点名违规路径（缺 spec 必须**响亮**且**点名**）。 */
function missingSpecProblems(outcome: { value?: ReadyResult; error?: unknown }): string[] {
	if (outcome.value !== undefined) return ["silent-unfiltered-fallback"];
	const env = errorEnvelope(outcome.error);
	const problems: string[] = [];
	if (env.status !== "error") problems.push("not-an-error-envelope");
	if (env.code !== "VALIDATION") problems.push(`code=${env.code}`);
	if (!/administration\/settings\/issue-links/.test(env.hint ?? ""))
		problems.push("no-config-pointer");
	return problems;
}

// ---------------------------------------------------------------------------
// F. 结构存在性哨兵
// ---------------------------------------------------------------------------

/** 返回体里不许再出现已删除的键（两个真相源 ⇒ 漂移）。 */
function removedKeyProblems(r: Record<string, unknown>): string[] {
	const problems: string[] = [];
	if ("blockingSpecIds" in r) problems.push("blockingSpecIds-resurrected");
	if ("blockingFilterApplied" in r) problems.push("blockingFilterApplied-resurrected");
	if (!Array.isArray(r.blockingLinkNames)) problems.push("blockingLinkNames-missing");
	return problems;
}

/** 注册面 schema：新增 name 参数在，旧 spec-id 参数彻底不在。 */
function schemaProblems(params: unknown): string[] {
	const props = (params as { properties?: Record<string, unknown> } | undefined)?.properties;
	if (props === undefined) return ["schema-properties-missing"];
	const problems: string[] = [];
	if (!("blockingLinkNames" in props)) problems.push("blockingLinkNames-not-registered");
	if ("blockingSpecIds" in props) problems.push("blockingSpecIds-still-registered");
	const required = (params as { required?: unknown }).required;
	if (Array.isArray(required) && required.includes("blockingSpecIds"))
		problems.push("blockingSpecIds-still-required");
	return problems;
}

describe("guard A · 阻塞轴下推后请求面恒 1（pi-onedev#72）", () => {
	it("默认调用（不给任何阻塞参数）⇒ 恰好 2 次 list（前沿+探测），零 /links、零 /issues/{id}、零 /fields", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			expect(requestProblems(srv.requests), "请求面退化了").toEqual([]);
			expect(r.checked, "服务端返回行数 == 结果行数（下推后没有二次筛）").toBe(r.readyCount);
			expect(r.blockingLinkNames).toEqual([...DEFAULT_READY_BLOCKING_LINK_NAMES]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 反证 · 合成一条 /links 请求（逐候选扫边的形态）⇒ 点名 per-candidate-link-scan", () => {
		expect(
			requestProblems([
				{ path: "/~api/issues" },
				{ path: "/~api/issues" },
				{ path: "/~api/issues/10/links" },
			])
		).toEqual(["per-candidate-link-scan", "total-requests=3"]);
	});

	it("🔴 反证 · 合成邻居状态请求 ⇒ 点名 per-issue-neighbour-fetch；三条 list ⇒ 点名 list-requests", () => {
		expect(
			requestProblems([
				{ path: "/~api/issues" },
				{ path: "/~api/issues" },
				{ path: "/~api/issues/25" },
			])
		).toEqual(["per-issue-neighbour-fetch", "total-requests=3"]);
		expect(
			requestProblems([
				{ path: "/~api/issues" },
				{ path: "/~api/issues" },
				{ path: "/~api/issues" },
			])
		).toEqual(["list-requests=3", "total-requests=3"]);
	});

	it("🔴 反证 · 一条请求都没发 ⇒ 点名 no-list-request（防「空日志恒真」）", () => {
		expect(requestProblems([])).toEqual(["no-list-request", "total-requests=0"]);
	});
});

describe("guard B · 与旧「逐候选扫边」算法集合等价（逐 id）", () => {
	it("地图作用域：下推结果 == 本地 oracle（被 open 阻塞的不在，被 closed 阻塞的在）", async () => {
		const world = blockedWorld();
		const srv = await startFakeIssues(world);
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			const oracle = localFrontier(world, { mapId: MAP_ID });
			expect(equivalenceProblems(sortedIds(r.issues), oracle), "下推与逐票扫边不等").toEqual([]);
			// 正面判据（防空集恒真）：oracle 非空、且恰好点名一张票。
			expect(oracle, "夹具退化成空集 ⇒ 等价断言会恒真").toEqual([51]);
			expect(sortedIds(r.issues)).toEqual([51]);
			expect(r.issues.map((i) => i.number)).toEqual([86]);
		} finally {
			await srv.close();
		}
	});

	it("项目级扫描：同一份 oracle 也必须逐 id 相等（作用域不是唯一变量）", async () => {
		const world = blockedWorld();
		const srv = await startFakeIssues(world);
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { project: PROJECT, verbose: true });
			const oracle = localFrontierIds(world, { projectPath: PROJECT });
			expect(equivalenceProblems(sortedIds(r.issues), oracle)).toEqual([]);
			// 60(#130) 自己是开放叶子且未被阻塞 ⇒ 在前沿里；50 被 60 阻塞 ⇒ 不在。
			expect(oracle).toEqual([51, 60]);
			expect(sortedIds(r.issues)).toEqual([51, 60]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 反证 · 判据能点名差异 id（不是只比长度）", () => {
		expect(equivalenceProblems([51, 60], [51])).toEqual(["pushdown-extra:60"]);
		expect(equivalenceProblems([51], [51, 60])).toEqual(["pushdown-missing:60"]);
	});
});

describe("guard C · 方向反证：换成出边名字必须点名差异 id（#2 回归）", () => {
	it('默认名 "Blocked By"（入边）⇒ #86 在前沿；换名 "Blocks"（出边）⇒ #85 顶替、#86 被误踢', async () => {
		const world = blockedWorld();
		const srv = await startFakeIssues(world);
		try {
			const base: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, verbose: true });
			const flipped = await capture(() =>
				readyIssues(srv.cli, {
					mapRef: MAP_REF,
					blockingLinkNames: ["Blocks"],
					verbose: true,
				})
			);
			const flippedIds = sortedIds(flipped.value?.issues ?? []);
			expect(flippedIds, "方向反了：出边不应把 source 侧票踢出前沿").not.toEqual(
				sortedIds(base.issues)
			);
			// 语义后果逐票点名：#86(51) 有出边 ⇒ 被误踢；#85(50) 无出边 ⇒ 误入。
			expect(equivalenceProblems(flippedIds, sortedIds(base.issues))).toEqual([
				"pushdown-extra:50",
				"pushdown-missing:51",
			]);
		} finally {
			await srv.close();
		}
	});
});

describe("guard D · 实例缺该 link spec 名 ⇒ 结构化错误点名，绝不静默退回未过滤", () => {
	it("🔴 不存在的名字 ⇒ 点名该名字 + 指路 issue-links 设置页，且不返回任何集合", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const outcome = await capture(() =>
				readyIssues(srv.cli, { mapRef: MAP_REF, blockingLinkNames: ["No Such Link"] })
			);
			expect(missingSpecProblems(outcome), "缺 spec 时仍返回了集合 ⇐ 静默降级").toEqual([]);
			const env = errorEnvelope(outcome.error);
			expect(env.message, "必须点名缺哪个 link spec").toContain("No Such Link");
			expect(env.message, "必须保留上游失败原文（否则无法区分语法错与缺 spec）").toMatch(
				/link spec/i
			);
			// 这次确实发了一次请求（谓词下推到服务端才可能 406/500），但结果必须是错误。
			expect(srv.requests.length).toBe(1);
		} finally {
			await srv.close();
		}
	});

	it("🔴 反证 · 抹掉错误、退回未过滤集合 ⇒ 点名 silent-unfiltered-fallback", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const ok: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(missingSpecProblems({ value: ok })).toEqual(["silent-unfiltered-fallback"]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 反证 · 错误码不可分支（不是 VALIDATION）⇒ 点名 code=", () => {
		const env = errorEnvelope(new Error("boom"));
		expect(missingSpecProblems({ error: new Error("boom") })).toContain(`code=${env.code}`);
	});

	it("406（评论 5978 记录的形态）同样结构化；非 link-spec 失败必须原样透传", () => {
		const malformed = new OneDevError(
			"HTTP 406: Malformed query: unknown link name: No Such Link",
			406,
			true
		);
		const wrapped = errorEnvelope(wrapBlockingPushdownFailure(malformed, ["No Such Link"]));
		expect(wrapped.code, "406 也要归到可分支的 VALIDATION（fix=改配置，不是重试）").toBe(
			"VALIDATION"
		);
		expect(wrapped.message).toContain("No Such Link");
		expect(wrapped.hint ?? "").toContain("administration/settings/issue-links");
		// 非 link-spec 失败（401/网络）不得被伪装成「缺 spec」——身份原样透传。
		const auth = new OneDevError("HTTP 401: unauthorized", 401, true);
		expect(wrapBlockingPushdownFailure(auth, ["Blocked By"])).toBe(auth);
	});
});

describe("guard E · 值域非法 ⇒ VALIDATION + 零 HTTP（[] 不再能表达「关闭过滤」）", () => {
	const illegals: Array<{ label: string; value: unknown }> = [
		{ label: "显式 []（旧的关闭过滤口子）", value: [] },
		{ label: "不是数组", value: "Blocked By" },
		{ label: "元素是数字（类型面被绕过）", value: [3] },
		{ label: "元素是空串", value: [""] },
		{ label: "元素是纯空白", value: ["Blocked By", "   "] },
	];

	for (const { label, value } of illegals) {
		it(`blockingLinkNames=${JSON.stringify(value)} ⇒ VALIDATION + 零请求（${label}）`, async () => {
			const srv = await startFakeIssues(makeWorld());
			try {
				const outcome = await capture(() =>
					// biome-ignore lint/suspicious/noExplicitAny: 非法形态必须绕过类型面才能实测
					readyIssues(srv.cli, { mapRef: MAP_REF, blockingLinkNames: value as any })
				);
				expect(outcome.value, `${label} 仍返回了成功结果`).toBeUndefined();
				const env = errorEnvelope(outcome.error);
				expect(env.code, "必须是 VALIDATION（机器可辨）").toBe("VALIDATION");
				expect(env.message, "必须点名参数").toContain("blockingLinkNames");
				expect(srv.requests, "fail-closed 不许先发一次请求再报错").toEqual([]);
			} finally {
				await srv.close();
			}
		});
	}

	it("缺省 / null ⇒ 采用默认名（恒开），而不是报错或不过滤", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const a: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF });
			const b: ReadyResult = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				// biome-ignore lint/suspicious/noExplicitAny: null 只能绕过类型面实测
				blockingLinkNames: null as any,
			});
			expect(a.blockingLinkNames).toEqual([BLOCKED_BY]);
			expect(b.blockingLinkNames).toEqual([BLOCKED_BY]);
			expect(sortedIds(a.issues)).toEqual(sortedIds(b.issues));
			// 容器探测 query 是**结构轴**（`has any "Sub Issues"`），刻意不带阻塞谓词；
			// 阻塞子句的恒开判据打在前沿 query 上（= 非探测的那几条）。
			const frontierQueries = srv.queries.filter((q) => q.includes('"Assignees" is empty'));
			expect(frontierQueries.length).toBeGreaterThan(0);
			expect(frontierQueries.every((q) => q.includes(`not (any "${BLOCKED_BY}" matching`))).toBe(
				true
			);
		} finally {
			await srv.close();
		}
	});
});

describe("guard F · 单一真相源：删掉的键不许复活（返回体 + 注册面 schema）", () => {
	it("真实返回体不含 blockingSpecIds / blockingFilterApplied，且带 blockingLinkNames", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(removedKeyProblems(r as unknown as Record<string, unknown>)).toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 F1 · 把 blockingFilterApplied 塞回返回体 ⇒ 点名 blockingFilterApplied-resurrected", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(
				removedKeyProblems({ ...r, blockingFilterApplied: true } as unknown as Record<
					string,
					unknown
				>)
			).toEqual(["blockingFilterApplied-resurrected"]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 F2 · 把 blockingSpecIds 塞回返回体 ⇒ 点名 blockingSpecIds-resurrected", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF });
			expect(
				removedKeyProblems({ ...r, blockingSpecIds: [3] } as unknown as Record<string, unknown>)
			).toEqual(["blockingSpecIds-resurrected"]);
		} finally {
			await srv.close();
		}
	});

	it("注册面：blockingLinkNames 已注册，blockingSpecIds 彻底下线", () => {
		expect(readyTool, "注册面里没有 onedev_frontier").toBeDefined();
		expect(schemaProblems(readyTool?.parameters)).toEqual([]);
	});

	it("🔴 变异 F3/F4 · 旧参数塞回 properties / required ⇒ 点名对应违规", () => {
		const props = (readyTool?.parameters as { properties: Record<string, unknown> }).properties;
		expect(
			schemaProblems({ properties: { ...props, blockingSpecIds: { type: "array" } } })
		).toEqual(["blockingSpecIds-still-registered"]);
		const { blockingLinkNames: _dropped, ...withoutNames } = props;
		expect(schemaProblems({ properties: withoutNames })).toEqual([
			"blockingLinkNames-not-registered",
		]);
		expect(schemaProblems({ properties: props, required: ["blockingSpecIds"] })).toEqual([
			"blockingSpecIds-still-required",
		]);
	});
});
