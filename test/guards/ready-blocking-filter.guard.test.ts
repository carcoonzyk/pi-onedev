/**
 * 守卫：`onedev_ready` 的阻塞过滤**不得静默降级**（pi-onedev#82，同类复发第 3 次）。
 *
 * ---------------------------------------------------------------------------
 * 要拦的到底是什么形态
 * ---------------------------------------------------------------------------
 * 改造前：`const specIds = params.blockingSpecIds ?? null;` —— 缺省时阻塞过滤器被
 * **静默跳过**，返回值仍是 `readyCount` / "ready frontier" 的口吻。于是同一个词覆盖
 * 两个语义（过滤过的前沿 / 未过滤的「未关+未派+叶子」），靠一个可选参数切换，
 * 调用方在**成功路径上无法分辨**。#32 / #33 两次都按「改文档」收口，第 3 次缺陷
 * 原样回来 —— 所以这里判的是机器可读的**契约**，不是文案。
 *
 * ---------------------------------------------------------------------------
 * 四条判据轴（每条都点名，不退化成 `is_err()` / `len()`）
 * ---------------------------------------------------------------------------
 *  A. 缺省（undefined / null / 整个键不给）⇒ **响亮失败**：结构化 `code=VALIDATION`
 *     且**零 HTTP**（不允许"先发一次列表请求再报错"，也不允许返回成功结果）。
 *  B. 两向语义钉死：**同一张**被阻塞票 `#85`——给 `[3]` ⇒ 不在结果集；显式 `[]`
 *     ⇒ 在结果集**且**返回体诚实标记 `blockingFilterApplied:false`。
 *  C. 值域：`[0]` / `[-3]` / `[1.5]` / `["3"]` 这类永远匹配不到真实 spec 的输入
 *     同样必须 fail-fast（否则它们等价于"过滤器开了但一条边都比不中"= 同一种静默降级）。
 *  D. 返回体自洽谓词 `markerProblems()`：marker 不许与 `blockingSpecIds` 打架，
 *     也不许在没有 disclosures 的情况下声称"未过滤"——每条都配**能编译的变异**反证。
 *
 * 断言域一律用**票号语义谓词**（`#85` 是否在结果集），不写 `break` / 前 N / 下标 / 行区间。
 */
import { describe, expect, it } from "vitest";

import { startFakeIssues } from "../support/fake-issues-server.js";
import { PROJECT, makeWorld } from "../support/ready-world.js";
import { collectToolSurface } from "../support/tool-surface-snapshot.js";

const readyUrl = new URL("../../dist/ready.js", import.meta.url).pathname;
const { readyIssues } = await import(readyUrl);
const errorsUrl = new URL("../../dist/errors.js", import.meta.url).pathname;
const { errorEnvelope } = await import(errorsUrl);

const surface = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);
const readyTool = surface.tools.find((t) => t.name === "onedev_ready");

type ReadyResult = import("../../dist/ready.js").ReadyResult;

const MAP_REF = `${PROJECT}#84`;
const BLOCKING_SPEC_IDS = [3];
/** 夹具里被 `#90`(id 25) 以 spec 3 **入边**阻塞的那张子票 —— 两向对照的同一张票。 */
const BLOCKED_NUMBER = 85;
/** 同批候选里的未被阻塞票（防空集恒真：结果集不能整批为空）。 */
const UNBLOCKED_NUMBER = 86;
/** 阻塞邻居 `#90`(id 25) 的内部 id —— 过滤器真的执行过时必然被读一次。 */
const BLOCKER_NEIGHBOR_PATH = "/~api/issues/25";

/** 结果集的票号集合（语义谓词域：票号，不是下标/行号）。 */
function readyNumbers(r: ReadyResult): number[] {
	return r.issues.map((i) => i.number);
}

/** 跑一次调用，把「成功值 / 抛出值」都收下来（缺省路径必须是被抛出的那一侧）。 */
async function capture<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown }> {
	try {
		return { value: await fn() };
	} catch (err) {
		return { error: err };
	}
}

/**
 * 返回体自洽谓词：空数组 = 合规；否则**点名违规路径**。
 * 这是 D 轴唯一的真相源，下面每条变异反证都断言违规路径**精确地**是哪一条。
 */
function markerProblems(r: Partial<ReadyResult>): string[] {
	const problems: string[] = [];
	if (typeof r.blockingFilterApplied !== "boolean") return ["marker-missing"];
	const applied = r.blockingFilterApplied;
	const ids = Array.isArray(r.blockingSpecIds) ? r.blockingSpecIds : null;
	if (ids === null) return ["blockingSpecIds-not-an-array"];
	if (ids.length === 0 && applied) problems.push("empty-ids-claimed-applied");
	if (ids.length > 0 && !applied) problems.push("nonempty-ids-claimed-disabled");
	// 未过滤时必须在 note 上留下机器可读的自我声明，否则它就是第 3 次复发的那个形态：
	// 一个「未过滤」的集合以权威口吻冒充 frontier。
	if (!applied && !/(阻塞过滤|blockingFilterApplied)/.test(r.note ?? ""))
		problems.push("disabled-without-note");
	return problems;
}

describe("guard A · 缺省 blockingSpecIds ⇒ 响亮失败且零 HTTP（pi-onedev#82）", () => {
	const omissions: Array<{ label: string; params: Record<string, unknown> }> = [
		{ label: "整个键不给（最危险：fresh session 起手式）", params: { mapRef: MAP_REF } },
		{ label: "显式 undefined", params: { mapRef: MAP_REF, blockingSpecIds: undefined } },
		{ label: "显式 null", params: { mapRef: MAP_REF, blockingSpecIds: null } },
		{ label: "纯项目扫描也不许静默跳过", params: { project: PROJECT } },
	];

	for (const { label, params } of omissions) {
		it(`缺省 ⇒ code=VALIDATION + 零请求（${label}）`, async () => {
			const srv = await startFakeIssues(makeWorld());
			try {
				const { value, error } = await capture(() =>
					// biome-ignore lint/suspicious/noExplicitAny: 缺省/非法形态必须绕过类型面才能实测
					readyIssues(srv.cli, params as any)
				);
				expect(
					value,
					`缺省 blockingSpecIds 仍返回了成功结果（readyCount=${value?.readyCount}）——这就是 #82 的静默降级`
				).toBeUndefined();
				const env = errorEnvelope(error);
				expect(env.status).toBe("error");
				expect(env.code, "缺省必须是 VALIDATION（机器可辨），不能是 UNKNOWN").toBe("VALIDATION");
				expect(env.message, "报错必须点名参数，否则调用方不知道改哪个键").toContain(
					"blockingSpecIds"
				);
				expect(env.hint ?? "", "必须给出显式退出口（[] = 我确实不要阻塞过滤）").toMatch(/\[\]/);
				expect(srv.requests, "fail-closed 不许先发一次请求再报错").toEqual([]);
			} finally {
				await srv.close();
			}
		});
	}
});

describe("guard B · 同一张被阻塞票的两向语义（#85）", () => {
	it("给 [3] ⇒ #85 不在结果集，#86 在；marker=applied 且确实读了阻塞邻居", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: BLOCKING_SPEC_IDS,
				verbose: true,
			});
			expect(readyNumbers(r), "被 #90 阻塞的 #85 不得出现在 frontier").not.toContain(
				BLOCKED_NUMBER
			);
			expect(readyNumbers(r), "未被阻塞的 #86 必须在（防结果集整批空 ⇒ 判据恒真）").toContain(
				UNBLOCKED_NUMBER
			);
			expect(r.blockingFilterApplied).toBe(true);
			expect(r.blockingSpecIds).toEqual(BLOCKING_SPEC_IDS);
			const paths = srv.requests.map((q) => q.path);
			expect(paths, "过滤真生效就必须读过阻塞邻居 #90").toContain(BLOCKER_NEIGHBOR_PATH);
			expect(markerProblems(r)).toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("显式 [] ⇒ 同一张 #85 出现在结果集，且返回体诚实标记 blockingFilterApplied:false", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: [],
				verbose: true,
			});
			expect(readyNumbers(r), "显式关闭过滤 ⇒ 被阻塞票按未过滤集合返回").toContain(BLOCKED_NUMBER);
			expect(readyNumbers(r)).toContain(UNBLOCKED_NUMBER);
			expect(r.blockingFilterApplied, "显式 [] 必须被机器标记为『未过滤』").toBe(false);
			expect(r.blockingSpecIds).toEqual([]);
			const paths = srv.requests.map((q) => q.path);
			expect(
				paths.filter((p) => p.endsWith("/links")),
				"空集 ⇒ 一条 /links 都不必发"
			).toEqual([]);
			expect(paths, "空集 ⇒ 不读任何阻塞邻居").not.toContain(BLOCKER_NEIGHBOR_PATH);
			expect(markerProblems(r)).toEqual([]);
		} finally {
			await srv.close();
		}
	});
});

describe("guard C · 值域非法 ⇒ fail-fast（永不匹配真实 spec 的输入等价于静默降级）", () => {
	const illegals: Array<{ label: string; value: unknown }> = [
		{ label: "含 0", value: [0] },
		{ label: "含负数", value: [-3] },
		{ label: "含小数", value: [1.5] },
		{ label: "含字符串（类型面被绕过）", value: ["3"] },
		{ label: "不是数组", value: 3 },
	];

	for (const { label, value } of illegals) {
		it(`blockingSpecIds=${JSON.stringify(value)} ⇒ VALIDATION + 零请求（${label}）`, async () => {
			const srv = await startFakeIssues(makeWorld());
			try {
				const { value: ok, error } = await capture(() =>
					// biome-ignore lint/suspicious/noExplicitAny: 非法形态必须绕过类型面才能实测
					readyIssues(srv.cli, { mapRef: MAP_REF, blockingSpecIds: value as any })
				);
				expect(ok, `非法值 ${JSON.stringify(value)} 仍返回了成功结果`).toBeUndefined();
				const env = errorEnvelope(error);
				expect(env.code).toBe("VALIDATION");
				expect(env.message).toContain("blockingSpecIds");
				expect(srv.requests).toEqual([]);
			} finally {
				await srv.close();
			}
		});
	}
});

describe("guard E · 缺省态在**注册面 schema** 上也不可表达（结构性消掉，不只靠核心断言）", () => {
	/** 返回体判据：`blockingSpecIds` 必须在 JSON Schema 的 `required` 里。 */
	function requiredProblems(params: Record<string, unknown> | undefined): string[] {
		const required = (params as { required?: unknown } | undefined)?.required;
		if (!Array.isArray(required)) return ["required-missing"];
		if (!required.includes("blockingSpecIds")) return ["blockingSpecIds-not-required"];
		return [];
	}

	it("onedev_ready 的 parameters.required 包含 blockingSpecIds", () => {
		expect(readyTool, "注册面里没有 onedev_ready").toBeDefined();
		expect(requiredProblems(readyTool?.parameters)).toEqual([]);
		// 反向存在性：该参数本身仍可被写入（不是被“必填化”成不可达）
		expect(
			Object.keys(
				(readyTool?.parameters as { properties?: Record<string, unknown> } | undefined)
					?.properties ?? {}
			)
		).toContain("blockingSpecIds");
	});

	it("🔴 变异 E1 · 从 required 里摧掉该键 ⇒ 点名 blockingSpecIds-not-required", () => {
		const params = readyTool?.parameters as { required: string[] };
		expect(requiredProblems({ ...params, required: [] })).toEqual(["blockingSpecIds-not-required"]);
	});

	it("🔴 变异 E2 · 整个 required 键消失（回到“可选参数”形态）⇒ 点名 required-missing", () => {
		const { required: _dropped, ...mutant } = readyTool?.parameters as { required: string[] };
		expect(requiredProblems(mutant)).toEqual(["required-missing"]);
	});
});

describe("guard D · 返回体自洽谓词 + 能编译的变异反证", () => {
	it("真实返回体在两向下都自洽（先证明谓词不是恒红）", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const applied = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: BLOCKING_SPEC_IDS,
				verbose: true,
			});
			const disabled = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: [],
				verbose: true,
			});
			expect(markerProblems(applied)).toEqual([]);
			expect(markerProblems(disabled)).toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 D1 · 抹掉 marker 字段（回到 #82 的『无字段区分』形态）⇒ 点名 marker-missing", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, blockingSpecIds: [] });
			const { blockingFilterApplied: _dropped, ...mutant } = r;
			expect(markerProblems(mutant)).toEqual(["marker-missing"]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 D2 · 未过滤却抹掉 note 的自我声明 ⇒ 点名 disabled-without-note", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, blockingSpecIds: [] });
			expect(markerProblems({ ...r, note: null })).toEqual(["disabled-without-note"]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 D3 · marker 与 spec ids 打架（空集却声称 applied）⇒ 点名 empty-ids-claimed-applied", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, { mapRef: MAP_REF, blockingSpecIds: [] });
			expect(markerProblems({ ...r, blockingFilterApplied: true })).toEqual([
				"empty-ids-claimed-applied",
			]);
		} finally {
			await srv.close();
		}
	});

	it("🔴 变异 D4 · 非空 spec ids 却声称 disabled ⇒ 点名 nonempty-ids-claimed-disabled", async () => {
		const srv = await startFakeIssues(makeWorld());
		try {
			const r: ReadyResult = await readyIssues(srv.cli, {
				mapRef: MAP_REF,
				blockingSpecIds: BLOCKING_SPEC_IDS,
			});
			// note 保留自我声明，隔离出**唯一**一条违规：marker 与 ids 打架。
			expect(
				markerProblems({ ...r, blockingFilterApplied: false, note: "blockingFilterApplied:false" })
			).toEqual(["nonempty-ids-claimed-disabled"]);
		} finally {
			await srv.close();
		}
	});
});
