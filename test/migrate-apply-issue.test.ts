/**
 * 迁移 apply（issue scope）行为测试（pi-onedev#195 / 194b）。
 *
 * 判据全部来自 #189 resolution（评论 12284）与伞票 #194 §3：
 *   - 保真度：新建单拿新号、submitter = token 持有人、provenance 记源号/源时间/源提交人；
 *   - 评论身份：管理员 token ⇒ userId = 原作者；非管理员 ⇒ 本人 + 首行标注原作者 + 预告降级；
 *   - 评论顺序：乱序输入 ⇒ 目标单按 (date,id) 升序落地（复用 #191）；
 *   - 附件：下载→上传→URL 重写；单个失败 ⇒ attachmentFailures 有项、保留源 URL、迁移仍完成；
 *   - relocate：源单被关闭 + 有指针评论 + 源单仍可 GET（未删）；
 *   - 幂等：连跑两次只建一个目标单（marker 命中复用）；
 *   - confirm 不匹配 ⇒ 零写入；
 *   - 半迁移：失败信封点名已完成/失败/未开始步骤。
 */
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OneDevError } from "../src/client.js";
import { applyIssue } from "../src/migrate/apply-issue.js";
import type { MigrateRequest } from "../src/migrate/plan-types.js";
import { findBareIssueRefs } from "../src/migrate/refs.js";
import {
	DST_PROJECT,
	FakeMigrateClient,
	type FakeWorldOptions,
	asMigrateClient,
	defaultWorld,
} from "./support/migrate-fake-client.js";

const REQUIRED: MigrateRequest = {
	scope: "issue",
	mode: "copy",
	refs: ["src/proj#196"],
	targetProject: "dst/proj",
	deleteSource: false,
	tombstone: false,
	dryRun: false,
	includeAttachments: true,
	confirm: "dst/proj",
};

let workDir = "";

beforeEach(() => {
	workDir = mkdtempSync(path.join("/mnt/tmp", "L195-apply-"));
});
afterEach(() => {
	rmSync(workDir, { recursive: true, force: true });
});

function setup(overrides: Partial<FakeWorldOptions> = {}) {
	const world = { ...defaultWorld(), ...overrides };
	const fake = new FakeMigrateClient(world);
	return { fake, cli: asMigrateClient(fake), request: { ...REQUIRED } };
}

async function run(fake: FakeMigrateClient, request: MigrateRequest) {
	return applyIssue(asMigrateClient(fake), request, {
		workDir,
		now: () => "2026-11-26T12:00:00.000Z",
	});
}

describe("migrate apply: 保真度（新号 / submitter / provenance）", () => {
	it("建新单：新号、submitter=token 持有人、provenance 记源号/源时间/源提交人", async () => {
		const { fake, request } = setup();
		const result = await run(fake, request);
		expect(result.status).toBe("ok");
		const applied = result.issues[0];
		expect(applied?.reused).toBe(false);
		expect(applied?.number).not.toBe(196);
		const target = fake.issue(applied.id);
		expect(target.title).toBe("迁移源工单");
		// submitter 由服务端决定 ⇒ 必须是 token 持有人（不是源的 user#5）。
		expect(target.submitterId).toBe(fake.operator.id);
		expect(target.description).toContain("### 迁移溯源（pi-onedev migrate）");
		expect(target.description).toContain("- 源工单：`src/proj#196`");
		expect(target.description).toContain("2026-11-26T06:33:12.079+00:00");
		expect(target.description).toContain("user#5");
		expect(target.description).toContain("<!-- pi-onedev:migrated-from:src/proj#196:");
		// 引用：集合内 #196 ⇒ 新号；集合外 #7 ⇒ 限定源项目。
		expect(target.description).toContain(`#${applied.number}`);
		expect(target.description).toContain("src/proj#7");
		expect(findBareIssueRefs(target.description, [applied.number])).toEqual([]);
	});

	it("字段：目标有同名规格的保留，缺失规格的只报告不创建（Iteration）", async () => {
		const { fake, request } = setup();
		const result = await run(fake, request);
		const create = fake.writes.find((w) => w.method === "POST" && w.path === "/issues");
		expect((create?.body as { fields?: unknown }).fields).toEqual({
			Priority: "Major",
			Type: ["Task"],
		});
		expect(result.issues[0]?.fields).toEqual({
			applied: ["Priority", "Type"],
			skipped: ["Iteration"],
		});
	});

	it("confidential 保真：源密级为 true ⇒ 目标置密用已验证端点", async () => {
		const world = defaultWorld();
		(world.issues?.[0] as { confidential: boolean }).confidential = true;
		const fake = new FakeMigrateClient(world);
		const result = await run(fake, { ...REQUIRED });
		expect(fake.issue(result.issues[0]?.id as number).confidential).toBe(true);
		expect(fake.writes.some((w) => w.path.endsWith("/confidential") && w.body === true)).toBe(true);
	});
});

describe("migrate apply: 评论身份与顺序", () => {
	it("管理员 token ⇒ userId = 原作者；乱序输入按 (date,id) 升序落地；首行记原作者与原时间", async () => {
		const { fake, request } = setup();
		const result = await run(fake, request);
		const posts = fake.writes.filter((w) => w.method === "POST" && w.path === "/issue-comments");
		expect(posts.map((w) => (w.body as { userId: number }).userId)).toEqual([8, 7]);
		const bodies = posts.map((w) => (w.body as { content: string }).content);
		expect(bodies[0]).toContain("> 原作者 user#8 · 2026-11-01T00:00:00Z");
		expect(bodies[1]).toContain("> 原作者 user#7 · 2026-11-02T00:00:00Z");
		// 9001 正文里的 #196 ⇒ 目标新号（集合内改写）。
		expect(bodies[1]).toContain(`#${result.issues[0]?.number}`);
		expect(bodies[0]).toContain("migrated-comment-from:src/proj#196:9002");
		expect(result.issues[0]?.comments).toEqual({ posted: 2, skipped: 0, total: 2 });
		// 评论落在目标单上（不是源单）。
		expect(fake.commentsOf(result.issues[0]?.id as number).map((c) => c.userId)).toEqual([8, 7]);
	});

	it("非管理员 token ⇒ 降级为本人发布 + 首行标注原作者，且结果里显式告警", async () => {
		const { fake, request } = setup({ settingsStatus: 403 });
		const result = await run(fake, request);
		const posts = fake.writes.filter((w) => w.method === "POST" && w.path === "/issue-comments");
		expect(posts.map((w) => (w.body as { userId: number }).userId)).toEqual([1, 1]);
		expect((posts[0]?.body as { content: string }).content).toContain("> 原作者 user#8");
		expect(result.warnings.join("\n")).toContain("author-preservation-degraded");
	});
});

describe("migrate apply: 附件（下载→上传→URL 重写，失败不中断）", () => {
	it("成功项改写 URL；失败项保留源 URL 并记 attachmentFailures，迁移仍完成", async () => {
		const world = defaultWorld();
		(world.issues?.[0] as { description: string }).description =
			"正文 #196\n\n![shot](/~downloads/projects/11/attachments/uuid-196/shot.png)";
		(world.comments?.[1] as { content: string }).content =
			"日志 /~downloads/projects/11/attachments/uuid-196/log.txt";
		world.failUploadNames = ["log.txt"];
		const fake = new FakeMigrateClient(world);
		const result = await run(fake, { ...REQUIRED });
		expect(result.attachments.copied).toBe(1);
		expect(result.attachments.failed).toBe(1);
		expect(result.attachments.failures[0]).toMatchObject({ name: "log.txt", stage: "upload" });
		expect(result.status).toBe("partial");
		const target = fake.issue(result.issues[0]?.id as number);
		expect(target.description).toContain("/~downloads/projects/22/attachments/uuid-new-1/shot.png");
		expect(target.description).not.toContain(
			"/~downloads/projects/11/attachments/uuid-196/shot.png"
		);
		const bodies = fake.writes
			.filter((w) => w.path === "/issue-comments")
			.map((w) => (w.body as { content: string }).content);
		const logBody = bodies.find((b) => b.includes("日志")) as string;
		// 失败项保留源 URL（不中断、不静默丢），新 URL 只出现在成功项里。
		expect(logBody).toContain("/~downloads/projects/11/attachments/uuid-196/log.txt");
		expect(result.warnings.join("\n")).toContain("attachment");
	});

	it("includeAttachments=false ⇒ 不下载不上传，正文保留源 URL", async () => {
		const world = defaultWorld();
		(world.issues?.[0] as { description: string }).description =
			"正文 ![shot](/~downloads/projects/11/attachments/uuid-196/shot.png)";
		const fake = new FakeMigrateClient(world);
		const result = await run(fake, { ...REQUIRED, includeAttachments: false });
		expect(result.attachments.included).toBe(false);
		expect(fake.attachmentsUploaded()).toEqual([]);
		expect(fake.issue(result.issues[0]?.id as number).description).toContain("projects/11/");
	});
});

describe("migrate apply: 幂等 / confirm / 半迁移信封", () => {
	it("连跑两次只建一个目标单：第二次 marker 命中复用，评论不重复", async () => {
		const { fake, request } = setup();
		const first = await run(fake, request);
		const second = await run(fake, request);
		expect(second.issues[0]?.reused).toBe(true);
		expect(second.issues[0]?.id).toBe(first.issues[0]?.id);
		expect(fake.issues.filter((i) => i.projectId === DST_PROJECT.id)).toHaveLength(1);
		expect(second.issues[0]?.comments).toEqual({ posted: 0, skipped: 2, total: 2 });
		expect(fake.commentsOf(first.issues[0]?.id as number)).toHaveLength(2);
		expect(fake.writes.filter((w) => w.method === "POST" && w.path === "/issues")).toHaveLength(1);
	});

	it("confirm 与解析出的目标项目不精确相等 ⇒ VALIDATION 且零写入", async () => {
		const { fake } = setup();
		await expect(
			applyIssue(asMigrateClient(fake), { ...REQUIRED, confirm: "dst" }, { workDir })
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(fake.writes).toEqual([]);
		expect(fake.requests).toEqual(["GET /projects"]);
	});

	it("中途失败 ⇒ 信封点名已完成 / 失败 / 未开始步骤（不是静默半迁移）", async () => {
		const { fake, request } = setup({ failCommentPostAt: 2 });
		let caught: unknown;
		try {
			await run(fake, request);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(OneDevError);
		const details = (caught as OneDevError).details as {
			partial?: {
				failedStep: string;
				completedSteps: string[];
				pendingSteps: string[];
				resume: { marker: string | null; targetRef: string | null };
			};
		};
		expect(details.partial?.failedStep).toBe("comments");
		expect(details.partial?.completedSteps).toEqual(
			expect.arrayContaining(["snapshot", "idempotency", "create", "attachments"])
		);
		// pending = 失败步骤**之后**尚未开始的步骤（失败步骤自己由 failedStep 点名）。
		expect(details.partial?.pendingSteps).toEqual(
			expect.arrayContaining(["links", "state", "provenance", "relocate"])
		);
		expect(details.partial?.resume.marker).toContain("<!-- pi-onedev:migrated-from:src/proj#196:");
	});
});

describe("migrate apply: 排期与预估工时（评审 P1-1）", () => {
	it("同 fork root：源迭代排进目标单 + 预估工时写入（建单阶段，先于评论）", async () => {
		const world = defaultWorld();
		(world.projects as Array<{ id: number; path: string }>) = [
			{ id: 10, path: "product" },
			{ id: 11, path: "product/src" },
			{ id: 22, path: "product/dst" },
		];
		(world.issues?.[0] as { projectId: number }).projectId = 11;
		(world.issues?.[0] as { ownEstimatedTime: number }).ownEstimatedTime = 120;
		world.iterations = [{ id: 71, name: "Sprint 71", projectId: 10 }];
		world.issueIterations = { 101: [71] };
		const fake = new FakeMigrateClient(world);
		const result = await applyIssue(
			asMigrateClient(fake),
			{ ...REQUIRED, targetProject: "product/dst", confirm: "product/dst" },
			{ workDir }
		);
		const applied = result.issues[0];
		expect(fake.iterationsOf(applied?.id as number)).toEqual([71]);
		expect(fake.estimatedTimeOf(applied?.id as number)).toBe(120);
		expect(applied?.iterations).toEqual({
			source: [71],
			applied: [71],
			outOfScope: [],
			error: null,
		});
		expect(applied?.estimatedTime).toEqual({ minutes: 120, status: "applied", detail: null });
		// 排期/预估工时属于建单阶段：必须先于第一条评论 POST。
		const schedIdx = fake.writes.findIndex((w) => /\/issues\/\d+\/iterations$/.test(w.path));
		const estimateIdx = fake.writes.findIndex((w) => w.path.endsWith("/own-estimated-time"));
		const firstCommentIdx = fake.writes.findIndex((w) => w.path === "/issue-comments");
		expect(schedIdx).toBeGreaterThanOrEqual(0);
		expect(estimateIdx).toBeGreaterThan(schedIdx);
		expect(firstCommentIdx).toBeGreaterThan(estimateIdx);
	});

	it("跨 fork root：不在目标项目层级内的迭代不写、只报告（不中断迁移）", async () => {
		const world = defaultWorld();
		(world.projects as Array<{ id: number; path: string }>) = [
			{ id: 10, path: "product" },
			{ id: 11, path: "product/src" },
			{ id: 22, path: "product/dst" },
			{ id: 33, path: "other/proj" },
		];
		(world.issues?.[0] as { projectId: number }).projectId = 11;
		world.iterations = [
			{ id: 71, name: "Sprint 71", projectId: 10 },
			{ id: 72, name: "别处的迭代", projectId: 33 },
		];
		world.issueIterations = { 101: [71, 72] };
		const fake = new FakeMigrateClient(world);
		const result = await applyIssue(
			asMigrateClient(fake),
			{ ...REQUIRED, targetProject: "product/dst", confirm: "product/dst" },
			{ workDir }
		);
		const applied = result.issues[0];
		expect(fake.iterationsOf(applied?.id as number)).toEqual([71]);
		expect(applied?.iterations).toEqual({
			source: [71, 72],
			applied: [71],
			outOfScope: [72],
			error: null,
		});
		expect(result.warnings.join("\n")).toContain("iterations");
		expect(result.warnings.join("\n")).toContain("72");
		expect(result.issues[0]?.comments.posted).toBe(2);
	});

	it("time tracking 不可见（wire 没有 ownEstimatedTime）⇒ 跳过并报告，不发写请求", async () => {
		const { fake, request } = setup();
		const result = await run(fake, request);
		expect(result.issues[0]?.estimatedTime).toEqual({
			minutes: null,
			status: "skipped",
			detail: "ownEstimatedTime 不可见（time tracking 未启用或无权限）",
		});
		expect(fake.writes.some((w) => w.path.endsWith("/own-estimated-time"))).toBe(false);
		expect(result.warnings.join("\n")).toContain("estimated-time");
	});
});

describe("migrate apply: 链接 / 状态 / relocate", () => {
	it("幂等重跑不重复建链接边（同 (source,target,specId) 跳过并计数）", async () => {
		const { fake, request } = setup();
		const first = await run(fake, request);
		const targetId = first.issues[0]?.id as number;
		expect(first.links).toMatchObject({ posted: 1, skipped: 0, existingSkipped: 0 });
		const second = await run(fake, request);
		expect(second.links).toMatchObject({ posted: 0, skipped: 1, existingSkipped: 1 });
		expect(
			fake.links.filter((l) => l.sourceId === targetId && l.targetId === 201 && l.specId === 3)
		).toHaveLength(1);
	});

	it("未迁移工单的链接保持跨项目原生链接（方向与 specId 不变）", async () => {
		const fake = new FakeMigrateClient(defaultWorld());
		const result = await run(fake, { ...REQUIRED });
		const link = fake.writes.find((w) => w.path === "/issue-links");
		expect(link?.body).toMatchObject({
			sourceId: result.issues[0]?.id,
			targetId: 201,
			specId: 3,
		});
		expect(result.links.posted).toBe(1);
	});

	it("目标无同名状态 ⇒ 跳过并报告，不发 state-transitions", async () => {
		const world = defaultWorld();
		(world.issues?.[0] as { state: string }).state = "In Review";
		const fake = new FakeMigrateClient(world);
		const result = await run(fake, { ...REQUIRED });
		expect(result.issues[0]?.state).toMatchObject({ status: "skipped" });
		expect(fake.writes.some((w) => w.path.endsWith("/state-transitions"))).toBe(false);
		expect(result.warnings.join("\n")).toContain("In Review");
	});

	it("目标有同名状态 ⇒ 一次 state-transitions", async () => {
		const world = defaultWorld();
		(world.issues?.[0] as { state: string }).state = "Closed";
		const fake = new FakeMigrateClient(world);
		const result = await run(fake, { ...REQUIRED });
		const transitions = fake.writes.filter((w) => w.path.endsWith("/state-transitions"));
		expect(transitions).toHaveLength(1);
		expect((transitions[0]?.body as { state: string }).state).toBe("Closed");
		expect(fake.issue(result.issues[0]?.id as number).state).toBe("Closed");
	});

	it("relocate：源单被关闭 + 有指针评论 + 源单仍可读（永不删除）", async () => {
		const { fake, request } = setup();
		const result = await run(fake, { ...request, mode: "relocate" });
		const source = fake.issue(101);
		expect(source.state).toBe("Closed");
		const pointer = fake.commentsOf(101).find((c) => c.content.includes("已迁移"));
		expect(pointer?.content).toContain(`dst/proj#${result.issues[0]?.number}`);
		expect(pointer?.content).toContain("永不删除");
		expect(result.relocate?.sources[0]).toMatchObject({ ref: "src/proj#196", closed: true });
		expect(result.relocate?.sources[0]?.pointerCommentId).toBe(pointer?.id);
		// 源单没有被删：仍在 issue 表里（GET /issues/101 仍成功）。
		expect(fake.issues.some((i) => i.id === 101)).toBe(true);
		// 源单自己的评论不被搬走（copy 语义），只在末尾多一条指针。
		expect(fake.commentsOf(101).map((c) => c.id)).toEqual([9001, 9002, pointer?.id]);
	});

	it("copy 模式不留指针评论、不关源单", async () => {
		const { fake, request } = setup();
		const result = await run(fake, request);
		expect(fake.issue(101).state).toBe("Open");
		expect(result.relocate).toBeNull();
		expect(fake.commentsOf(101)).toHaveLength(2);
	});
});
