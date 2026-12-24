/**
 * 迁移 dry-run 计划（pi-onedev#196）：真业务函数 + 进程内假 client。
 *
 * 判据：分节齐全、规格缺失只报告不抛错不建单、引用明细落地、幂等只读预检、
 * **任何 POST/PUT/DELETE 调用都为 0**（fake 会把写方法记进 writes 并抛错）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { type OneDevClient, OneDevError } from "../src/client.js";
import { type MigrateRequest, migrateDryRun } from "../src/migrate/plan.js";

interface World {
	projects: Array<{ id: number; path: string }>;
	issues: Array<Record<string, unknown>>;
	targetIssues: Array<Record<string, unknown>>;
	comments: Array<{
		id: number;
		userId: number;
		date: string;
		content: string;
		revisionCount: number;
	}>;
	fields: Record<string, unknown>;
	links: Array<Record<string, unknown>>;
	fieldsStatus: number;
	settingsStatus: number;
	/** 幂等预检（marker 搜索）状态：非 200 ⇒ 预检降级，报告必须透出病因（评审 W-2）。 */
	precheckStatus: number;
	linkNames: string[];
	/** 迭代目录（评审 P1-1：dry-run 必须把排期纳入计划）。 */
	iterations: Array<{ id: number; name: string; projectId: number }>;
	/** 工单 → 已排期迭代 id。 */
	issueIterations: Record<number, number[]>;
	/** `GET /issues/{id}/iterations` 的可读性：非 200 ⇒ 排期降级（不弄死 dry-run）。 */
	iterationsStatus: number;
}

function world(overrides: Partial<World> = {}): World {
	return {
		projects: [
			{ id: 11, path: "src/proj" },
			{ id: 22, path: "dst/proj" },
		],
		issues: [
			{
				id: 101,
				number: 196,
				projectId: 11,
				title: "source issue",
				state: "Open",
				confidential: false,
				submitDate: "2026-11-26T06:33:12.079+00:00",
				submitterId: 5,
				description: "see #196 and #7, plus src/proj#196 and https://x.test/p#9",
			},
		],
		targetIssues: [],
		// 故意乱序：计划必须复用 #191 的 (date,id) 升序，而不是服务端返回顺序。
		comments: [
			{
				id: 9001,
				userId: 7,
				date: "2026-11-02T00:00:00Z",
				content: "later #196",
				revisionCount: 1,
			},
			{
				id: 9002,
				userId: 8,
				date: "2026-11-01T00:00:00Z",
				content: "earlier #7",
				revisionCount: 0,
			},
		],
		fields: { Priority: "Major", Type: ["Task"], Iteration: "Sprint 1" },
		links: [{ id: 55, sourceId: 101, targetId: 201, specId: 3 }],
		fieldsStatus: 200,
		settingsStatus: 200,
		precheckStatus: 200,
		linkNames: ["Blocks", "Blocked By", "Related", "Sub Issues"],
		iterations: [{ id: 71, name: "Sprint 71", projectId: 22 }],
		issueIterations: { 101: [71] },
		iterationsStatus: 200,
		...overrides,
	};
}

/** 进程内假 client：只读面按路径分发；任何写方法都记录并抛错（dry-run 零写判据）。 */
class FakeClient {
	readonly server = "https://mock.onedev.test";
	readonly accountName = "tester";
	readonly requests: string[] = [];
	readonly writes: string[] = [];
	constructor(private readonly w: World) {}
	mask(text: string): string {
		return text;
	}
	private detail(id: number): Record<string, unknown> {
		const hit = [...this.w.issues, ...this.w.targetIssues].find((i) => i.id === id);
		if (hit === undefined) throw new Error(`fake: issue ${String(id)} not found`);
		return hit;
	}
	async get<T>(path: string, query?: Record<string, unknown>): Promise<T> {
		this.requests.push(`GET ${path} ${JSON.stringify(query ?? {})}`);
		if (path === "/projects") return this.w.projects as T;
		if (path.startsWith("/projects/")) {
			const id = Number(path.slice("/projects/".length));
			const p = this.w.projects.find((x) => x.id === id);
			if (p === undefined) throw new Error(`fake: project ${String(id)} not found`);
			return p as T;
		}
		if (path === "/tod/get-valid-issue-fields") {
			if (this.w.fieldsStatus !== 200) throw new OneDevError("forbidden", this.w.fieldsStatus);
			// 服务端形状是 {fieldName: {description,type}}（不是数组）。
			return {
				Priority: { description: "Expects one of: Major, Minor", type: "scalar" },
				Type: { description: "Expects one or more of: Task, Bug", type: "array" },
			} as T;
		}
		if (path === "/tod/get-valid-issue-links") return this.w.linkNames as T;
		if (path === "/settings/issue") {
			if (this.w.settingsStatus !== 200) throw new OneDevError("forbidden", this.w.settingsStatus);
			return {
				stateSpecs: [{ name: "Open" }, { name: "Closed" }],
				fieldSpecs: [
					{
						name: "Priority",
						choiceProvider: { choices: [{ value: "Major" }, { value: "Minor" }] },
					},
					{ name: "Type", choiceProvider: { choices: [{ value: "Task" }, { value: "Bug" }] } },
				],
			} as T;
		}
		if (path === "/issues") {
			const q = String(query?.query ?? "");
			if (q.includes('"Description" contains')) {
				if (this.w.precheckStatus !== 200) {
					throw new OneDevError("forbidden", this.w.precheckStatus);
				}
				return this.w.targetIssues as T;
			}
			const number = /\"Number\" is \"(\d+)\"/.exec(q)?.[1];
			const rows = [...this.w.issues, ...this.w.targetIssues].filter(
				(i) => String(i.number) === number
			);
			return rows as T;
		}
		if (/^\/issues\/\d+$/.test(path)) return this.detail(Number(path.split("/")[2])) as T;
		if (/^\/issues\/\d+\/fields$/.test(path)) return this.w.fields as T;
		if (/^\/issues\/\d+\/comments$/.test(path)) return this.w.comments as T;
		if (/^\/issues\/\d+\/links$/.test(path)) return this.w.links as T;
		if (/^\/issues\/\d+\/iterations$/.test(path)) {
			if (this.w.iterationsStatus !== 200)
				throw new OneDevError("forbidden", this.w.iterationsStatus);
			const id = Number(path.split("/")[2]);
			const ids = this.w.issueIterations[id] ?? [];
			return ids.map((iid) => {
				const it = this.w.iterations.find((x) => x.id === iid);
				const proj = this.w.projects.find((x) => x.id === it?.projectId);
				return {
					id: it?.id,
					name: it?.name,
					project: proj === undefined ? null : { id: proj.id, path: proj.path },
				};
			}) as T;
		}
		throw new Error(`fake: unhandled GET ${path}`);
	}
	async getPaged<T>(path: string, query?: Record<string, unknown>): Promise<T[]> {
		return (await this.get<T[]>(path, query)) as T[];
	}
	async getPagedResult<T>(path: string, query?: Record<string, unknown>) {
		const items = (await this.get<T[]>(path, query)) as T[];
		return {
			items,
			exhausted: true,
			completeness: { returned: items.length, truncated: false, nextOffset: null },
		};
	}
	async me() {
		return { id: 1, name: "tester" };
	}
	async post(path: string): Promise<never> {
		this.writes.push(`POST ${path}`);
		throw new Error(`dry-run 不得写入：POST ${path}`);
	}
	async put(path: string): Promise<never> {
		this.writes.push(`PUT ${path}`);
		throw new Error(`dry-run 不得写入：PUT ${path}`);
	}
	async del(path: string): Promise<never> {
		this.writes.push(`DELETE ${path}`);
		throw new Error(`dry-run 不得写入：DELETE ${path}`);
	}
	async request(method: string, path: string): Promise<never> {
		this.writes.push(`${method} ${path}`);
		throw new Error(`dry-run 不得写入：${method} ${path}`);
	}
	metricsSnapshot() {
		return {};
	}
	async downloadSitePath(): Promise<never> {
		throw new Error("not used");
	}
}

const ISSUE_REQUEST: MigrateRequest = {
	scope: "issue",
	mode: "copy",
	refs: ["src/proj#196"],
	targetProject: "dst/proj",
	deleteSource: false,
	tombstone: false,
	dryRun: true,
	includeAttachments: true,
};

function asClient(w: World): { cli: OneDevClient; fake: FakeClient } {
	const fake = new FakeClient(w);
	return { cli: fake as unknown as OneDevClient, fake };
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("migrate dry-run: issue scope", () => {
	it("分节齐全 + 零写入 + refs 明细落地 + 评论复用 (date,id) 升序", async () => {
		const { cli, fake } = asClient(world());
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.dryRun).toBe(true);
		expect(report.writes.performed).toBe(0);
		expect(fake.writes).toEqual([]);
		expect(Object.keys(report.plan).sort()).toEqual([
			"attachments",
			"blockers",
			"comments",
			"degradations",
			"fields",
			"links",
			"provenance",
			"refs",
			"scheduling",
			"states",
		]);
		expect(report.plan.provenance).toContain("<!-- pi-onedev:migrated-from:src/proj#196:");
		expect(report.plan.provenance).toContain("src/proj#196");
		// 评论顺序：9002(date 11-01) 在 9001(11-02) 之前（服务端数组是 9001 在前）。
		expect(report.plan.comments.items.map((c) => c.id)).toEqual([9002, 9001]);
		expect(report.plan.comments.ordered).toBe("(date,id) asc");
		// 引用：#196 是集合内但目标号未知 ⇒ unresolved；#7 集合外 ⇒ 限定。
		expect(report.plan.refs.unresolved).toBeGreaterThanOrEqual(1);
		expect(report.plan.refs.qualified).toBeGreaterThanOrEqual(1);
		expect(report.plan.refs.details.length).toBeGreaterThan(0);
		expect(report.plan.refs.mapping).toEqual([{ from: 196, to: null }]);
	});

	it("refs 分节的 ambiguous / typedQualified 从叶子聚合上来（消费端，不只是 rewrite 单测）", async () => {
		const w = world();
		const first = w.issues[0] as Record<string, unknown>;
		first.description = "问题-#7 / color: #123456 / build #3 / 真引用 #7";
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.plan.refs.ambiguous).toBe(1);
		// 评审 P2-1：build #3 现在**限定**为 build src/proj#3（不再静默跳过）。
		expect(report.plan.refs.typedQualified).toBe(1);
		expect(report.plan.refs.details.find((d) => d.typed === "build")).toMatchObject({
			from: 3,
			replacement: "src/proj#3",
			kind: "qualified",
		});
		expect(report.plan.refs.details.find((d) => d.from === 123456)?.ambiguous).toBe(
			"hex-color-like"
		);
		// 评审 P1-1 的原始反例：`问题-#7` 必须被限定（否则在目标项目错指 #7）。
		const probe = report.plan.refs.details.filter(
			(d) => d.context === "问题-#7 / color: #123456 / build #3 / 真引用 #7"
		);
		expect(probe.filter((d) => d.from === 7).map((d) => d.replacement)).toEqual([
			"src/proj#7",
			"src/proj#7",
		]);
		expect(fake.writes).toEqual([]);
	});

	it("规格缺失（字段/字段值/状态）只报告，不抛错、不建单", async () => {
		const { cli, fake } = asClient(
			world({
				fields: { Priority: "Blocker", Type: ["Task"], Iteration: "Sprint 1" },
			})
		);
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.plan.fields.missingSpecs.map((g) => g.field)).toContain("Iteration");
		expect(report.plan.fields.missingValues.map((g) => g.field)).toContain("Priority");
		expect(report.plan.states.missingSpecs).toEqual([]);
		expect(report.plan.states.preserved).toBe(true);
		expect(fake.writes).toEqual([]);
	});

	it("幂等预检失败 ⇒ checked:false + 病因透出（不是只有 unknown）", async () => {
		const { cli, fake } = asClient(world({ precheckStatus: 403 }));
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.idempotency.checked).toBe(false);
		expect(report.idempotency.action).toBe("unknown");
		expect(report.idempotency.error).toContain("forbidden");
		const gap = report.plan.degradations.find((d) => d.kind === "idempotency-precheck-unavailable");
		expect(gap?.detail).toContain("forbidden");
		expect(fake.writes).toEqual([]);
	});

	it("目标规格不可读 ⇒ degradation，不抛错", async () => {
		const { cli } = asClient(world({ settingsStatus: 403, fieldsStatus: 403 }));
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.plan.states.targetStates).toBeNull();
		expect(report.plan.degradations.map((d) => d.kind)).toEqual(
			expect.arrayContaining(["state-specs-unreadable", "field-specs-unreadable"])
		);
	});

	it("链接规格无 REST id 读口 ⇒ 显式 verified:false，不假装校验过", async () => {
		const { cli } = asClient(world());
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.plan.links.total).toBe(1);
		expect(report.plan.links.verified).toBe(false);
		expect(report.plan.links.missingSpecs).toEqual([]);
		expect(report.plan.degradations.map((d) => d.kind)).toContain("link-spec-ids-unreadable");
	});

	it("幂等预检只读：首跑 create；把首跑 marker 写进目标后 ⇒ reuse + 引用按已有新号改写", async () => {
		const w = world();
		const first = asClient(w);
		const r1 = await migrateDryRun(first.cli, ISSUE_REQUEST);
		expect(r1.idempotency.action).toBe("create");
		expect(r1.idempotency.checked).toBe(true);
		w.targetIssues = [
			{
				id: 301,
				number: 500,
				projectId: 22,
				title: "existing",
				state: "Open",
				description: r1.idempotency.marker,
			},
		];
		const second = asClient(w);
		const r2 = await migrateDryRun(second.cli, ISSUE_REQUEST);
		expect(r2.idempotency.action).toBe("reuse");
		expect(r2.plan.refs.rewritten).toBeGreaterThanOrEqual(1);
		expect(r2.plan.refs.mapping).toEqual([{ from: 196, to: 500 }]);
		expect(second.fake.writes).toEqual([]);
	});

	it("排期与预估工时进计划分节；跨 fork root 的迭代进 degradation（评审 P1-1）", async () => {
		const w = world();
		w.projects = [
			{ id: 10, path: "product" },
			{ id: 11, path: "product/src" },
			{ id: 22, path: "product/dst" },
			{ id: 33, path: "other/proj" },
		];
		(w.issues[0] as { projectId: number }).projectId = 11;
		(w.issues[0] as { ownEstimatedTime: number }).ownEstimatedTime = 120;
		w.iterations = [
			{ id: 71, name: "Sprint 71", projectId: 10 },
			{ id: 72, name: "别处的迭代", projectId: 33 },
		];
		w.issueIterations = { 101: [71, 72] };
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, {
			...ISSUE_REQUEST,
			targetProject: "product/dst",
		});
		expect(report.plan.scheduling?.iterations?.items).toEqual([
			{ id: 71, name: "Sprint 71", projectPath: "product", targetCompatible: true },
			{ id: 72, name: "别处的迭代", projectPath: "other/proj", targetCompatible: false },
		]);
		expect(report.plan.scheduling?.iterations?.preserved).toBe(1);
		expect(report.plan.scheduling?.iterations?.error).toBeNull();
		expect(report.plan.scheduling?.estimatedTime).toMatchObject({ minutes: 120, visible: true });
		expect(report.plan.degradations.map((d) => d.kind)).toContain(
			"iteration-out-of-target-hierarchy"
		);
		expect(report.writes.planned).toContain("issues.set-iterations");
		expect(report.writes.planned).toContain("issues.set-estimated-time");
		expect(fake.writes).toEqual([]);
	});

	it("迭代不可读 ⇒ 只降级不抛错；time tracking 不可见同样是报告项", async () => {
		const w = world({ iterationsStatus: 403 });
		(w.issues[0] as { ownEstimatedTime?: number }).ownEstimatedTime = undefined;
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.plan.scheduling?.iterations?.error).toContain("forbidden");
		expect(report.plan.scheduling?.estimatedTime?.visible).toBe(false);
		expect(report.plan.degradations.map((d) => d.kind)).toEqual(
			expect.arrayContaining(["iteration-scheduling-unreadable", "estimated-time-unreadable"])
		);
		expect(fake.writes).toEqual([]);
	});

	it("目标已有 marker 但源已变化 ⇒ conflict blocker（仍零写入）", async () => {
		const w = world();
		w.targetIssues = [
			{
				id: 301,
				number: 500,
				projectId: 22,
				title: "existing",
				state: "Open",
				description: "<!-- pi-onedev:migrated-from:src/proj#196:00000000 -->",
			},
		];
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, ISSUE_REQUEST);
		expect(report.idempotency.action).toBe("conflict");
		expect(report.plan.blockers.map((b) => b.kind)).toContain("source-changed-since-migration");
		expect(fake.writes).toEqual([]);
	});
});

const COMMENT_REQUEST: MigrateRequest = {
	scope: "comment",
	mode: "copy",
	refs: ["src/proj#196"],
	targetRef: "dst/proj#500",
	commentIds: [9001, 9999],
	deleteSource: true,
	tombstone: true,
	dryRun: true,
	includeAttachments: true,
};

describe("migrate dry-run: comment scope", () => {
	it("选中的评论按 (date,id) 重建计划；缺失 id 进 blocker；deleteSource 不再看环境门", async () => {
		const w = world();
		w.targetIssues = [
			{
				id: 301,
				number: 500,
				projectId: 22,
				title: "target",
				state: "Open",
				description: "target body",
			},
		];
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, COMMENT_REQUEST);
		expect(report.targetIssue?.number).toBe(500);
		expect(report.plan.comments.selected).toEqual([9001]);
		expect(report.plan.comments.missingIds).toEqual([9999]);
		expect(report.plan.comments.items[0]).toMatchObject({ id: 9001, rewritten: true });
		// 评论正文里的 #196 是源单 → 目标单号 500（集合内改写）。
		expect(report.plan.refs.rewritten).toBeGreaterThanOrEqual(1);
		expect(report.plan.blockers.map((b) => b.kind)).not.toContain("comment-hard-delete-disabled");
		expect(report.writes.planned).toContain("comments.tombstone");
		expect(report.writes.planned).toContain("comments.delete");
		expect(report.plan.fields.applicable).toBe(false);
		expect(report.plan.states.applicable).toBe(false);
		expect(report.plan.links.applicable).toBe(false);
		expect(fake.writes).toEqual([]);
	});

	it("tombstone=false（默认）⇒ planned 不含 comments.tombstone，仍列 comments.delete", async () => {
		const w = world();
		w.targetIssues = [
			{
				id: 301,
				number: 500,
				projectId: 22,
				title: "target",
				state: "Open",
				description: "target body",
			},
		];
		const { cli, fake } = asClient(w);
		const report = await migrateDryRun(cli, { ...COMMENT_REQUEST, tombstone: false });
		expect(report.writes.planned).toContain("comments.delete");
		expect(report.writes.planned).not.toContain("comments.tombstone");
		expect(fake.writes).toEqual([]);
	});
});
