/**
 * 评论跨工单搬运（comment scope apply）行为测试（pi-onedev#195 / 194b）。
 *
 * 判据（#194 §4 + pi-onedev#243）：读源评论 + 其引用的附件 → 幂等 marker → **附件先复制进目标 issue
 * 的 attachment group 再改 URL** → 目标单 POST → `deleteSource:true` 即复制后直接硬删源评论
 * （不再有环境门）；墓碑默认不写，仅 `tombstone:true` 时先写墓碑再硬删。
 */
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { OneDevClient } from "../src/client.js";
import { moveComments } from "../src/comments/move.js";
import {
	DST_PROJECT,
	FakeMigrateClient,
	type FakeWorldOptions,
	asMigrateClient,
	defaultWorld,
} from "./support/migrate-fake-client.js";

const TARGET_ISSUE = {
	id: 500,
	number: 500,
	projectId: DST_PROJECT.id,
	title: "评论迁移目标",
	description: "目标正文",
	state: "Open",
	confidential: false,
	submitDate: "2026-11-20T00:00:00.000Z",
	submitterId: 1,
};

let workDir = "";

beforeEach(() => {
	workDir = mkdtempSync(path.join("/mnt/tmp", "L195-move-"));
});
afterEach(() => {
	rmSync(workDir, { recursive: true, force: true });
});

function setup(overrides: Partial<FakeWorldOptions> = {}) {
	const world = { ...defaultWorld(), ...overrides };
	world.issues = [...(world.issues ?? []), TARGET_ISSUE];
	return new FakeMigrateClient(world);
}

function params(fake: FakeMigrateClient, overrides: Record<string, unknown> = {}) {
	return {
		ref: "src/proj#196",
		commentIds: [9001, 9002],
		targetRef: "dst/proj#500",
		deleteSource: false,
		includeAttachments: true,
		workDir,
		confirm: "dst/proj#500",
		tombstone: false,
		now: () => "2026-11-26T12:00:00.000Z",
		...overrides,
	};
}

function cliOf(fake: FakeMigrateClient): OneDevClient {
	return asMigrateClient(fake);
}

function indexOfWrite(
	fake: FakeMigrateClient,
	predicate: (w: { path: string; body: unknown }) => boolean
): number {
	return fake.writes.findIndex((w) => predicate(w));
}

describe("comment move: deleteSource 与墓碑参数", () => {
	it("deleteSource:true（无任何环境变量）⇒ 直接硬删，默认不写墓碑", async () => {
		const fake = setup();
		const result = await moveComments(cliOf(fake), params(fake, { deleteSource: true }));
		expect(result.posted).toBe(2);
		expect(result.hardDelete).toEqual({ requested: true, performed: true });
		expect(fake.commentsOf(101).some((c) => c.id === 9001 || c.id === 9002)).toBe(false);
		expect(fake.commentsOf(101)).toHaveLength(0);
		expect(fake.writes.filter((w) => w.method === "DELETE")).toHaveLength(2);
		expect(
			fake.writes.filter((w) => JSON.stringify(w.body ?? "").includes("pi-onedev:tombstone"))
		).toHaveLength(0);
		expect(result.comments.every((c) => c.deleted && c.tombstoneId === null)).toBe(true);
	});

	it("deleteSource:true + tombstone:true ⇒ 每条先写墓碑后硬删；墓碑不含原文", async () => {
		const fake = setup();
		const result = await moveComments(
			cliOf(fake),
			params(fake, { deleteSource: true, tombstone: true })
		);
		expect(result.hardDelete).toEqual({ requested: true, performed: true });
		const tombstones = fake
			.commentsOf(101)
			.filter((c) => c.content.includes("pi-onedev:tombstone"));
		expect(tombstones).toHaveLength(2);
		for (const id of [9001, 9002]) {
			const tomb = indexOfWrite(
				fake,
				(w) =>
					w.method === "POST" &&
					w.path === "/issue-comments" &&
					(w.body as { content?: string }).content?.includes(`被删评论 id: ${String(id)}`) === true
			);
			const del = indexOfWrite(fake, (w) => w.path === `/issue-comments/${String(id)}`);
			expect(tomb, `tombstone for ${String(id)}`).toBeGreaterThanOrEqual(0);
			expect(del).toBeGreaterThan(tomb);
		}
		expect(
			tombstones.some(
				(c) => c.content.includes("后发生的评论") || c.content.includes("先发生的评论")
			)
		).toBe(false);
		expect(result.comments.every((c) => c.deleted && typeof c.tombstoneId === "number")).toBe(true);
	});

	it("tombstone:true 但 deleteSource 非真 ⇒ VALIDATION 且零写入", async () => {
		const fake = setup();
		await expect(
			moveComments(cliOf(fake), params(fake, { deleteSource: false, tombstone: true }))
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(fake.writes).toEqual([]);
	});

	it("deleteSource:false（默认）⇒ 只复制，源条保留，硬删面报未请求", async () => {
		const fake = setup();
		const result = await moveComments(cliOf(fake), params(fake));
		expect(result.posted).toBe(2);
		expect(result.hardDelete).toEqual({ requested: false, performed: false });
		expect(fake.commentsOf(101).filter((c) => c.id === 9001 || c.id === 9002)).toHaveLength(2);
	});

	it("上次只复制、本次 deleteSource:true 重跑：不重复 POST，补删已搬源条（默认无墓碑）", async () => {
		const fake = setup();
		const first = await moveComments(cliOf(fake), params(fake));
		expect(first.posted).toBe(2);
		const second = await moveComments(cliOf(fake), params(fake, { deleteSource: true }));
		expect(second.posted).toBe(0);
		expect(second.skipped).toBe(2);
		expect(second.hardDelete).toEqual({ requested: true, performed: true });
		expect(fake.commentsOf(500)).toHaveLength(2);
		expect(fake.commentsOf(101)).toHaveLength(0);
		expect(
			fake.writes.filter((w) => JSON.stringify(w.body ?? "").includes("pi-onedev:tombstone"))
		).toHaveLength(0);
	});

	it("重跑补删时 tombstone:true 才补写墓碑（一次）", async () => {
		const fake = setup();
		await moveComments(cliOf(fake), params(fake));
		const second = await moveComments(
			cliOf(fake),
			params(fake, { deleteSource: true, tombstone: true })
		);
		expect(second.posted).toBe(0);
		expect(second.hardDelete).toEqual({ requested: true, performed: true });
		expect(
			fake.commentsOf(101).filter((c) => c.content.includes("pi-onedev:tombstone"))
		).toHaveLength(2);
		expect(fake.commentsOf(500)).toHaveLength(2);
	});
});

describe("comment move: 顺序 / 附件先复制 / 幂等 / 校验", () => {
	it("乱序输入按 (date,id) 升序落到目标单；作者与首行出处保留", async () => {
		const fake = setup();
		await moveComments(cliOf(fake), params(fake));
		const target = fake.commentsOf(500);
		expect(target.map((c) => c.userId)).toEqual([8, 7]);
		expect(target[0]?.content).toContain("> 原作者 user#8 · 2026-11-01T00:00:00Z");
		// 源工单号 #196 ⇒ 目标 #500（集合内改写）。
		expect(target[1]?.content).toContain("#500");
		expect(target[0]?.content).toContain("migrated-comment-from:src/proj#196:9002");
	});

	it("附件先复制进目标 issue group 再改 URL（跨项目硬要求）", async () => {
		const world = defaultWorld();
		(world.comments as Array<{ id: number; content: string }>)[0].content =
			"后发生的评论 #196 /~downloads/projects/11/attachments/uuid-196/shot.png";
		const fake = setup({ comments: world.comments, bytes: world.bytes });
		await moveComments(cliOf(fake), params(fake));
		const upload = indexOfWrite(fake, (w) => w.path.includes("/attachments/shot.png"));
		const firstPost = indexOfWrite(fake, (w) => w.path === "/issue-comments");
		expect(upload).toBeGreaterThanOrEqual(0);
		expect(firstPost).toBeGreaterThan(upload);
		const posted = fake.commentsOf(500).find((c) => c.content.includes("后发生的评论"));
		expect(posted?.content).toContain("/~downloads/projects/22/attachments/uuid-new-1/shot.png");
		expect(posted?.content).not.toContain("projects/11/attachments/uuid-196");
	});

	it("重复搬运同一批评论 ⇒ marker 命中跳过，不重复 POST", async () => {
		const fake = setup();
		const first = await moveComments(cliOf(fake), params(fake));
		const second = await moveComments(cliOf(fake), params(fake));
		expect(first.posted).toBe(2);
		expect(second.posted).toBe(0);
		expect(second.skipped).toBe(2);
		expect(fake.commentsOf(500)).toHaveLength(2);
	});

	it("commentIds 里有源单不存在的 id ⇒ VALIDATION 且零写入", async () => {
		const fake = setup();
		await expect(
			moveComments(cliOf(fake), params(fake, { commentIds: [9001, 424242] }))
		).rejects.toThrow(/424242/);
		expect(fake.writes).toEqual([]);
	});

	it("confirm 与解析出的目标引用不精确相等 ⇒ VALIDATION 且零写入", async () => {
		const fake = setup();
		await expect(
			moveComments(cliOf(fake), params(fake, { confirm: "dst/proj#500 " }))
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(fake.writes).toEqual([]);
	});

	it("目标与源相同 ⇒ 拒绝（零写入）", async () => {
		const fake = setup();
		await expect(
			moveComments(
				cliOf(fake),
				params(fake, { targetRef: "src/proj#196", confirm: "src/proj#196" })
			)
		).rejects.toMatchObject({ code: "VALIDATION" });
		expect(fake.writes).toEqual([]);
	});
});
