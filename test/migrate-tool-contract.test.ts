/**
 * onedev_migrate 参数契约（pi-onedev#196）：纯函数归一 + confirm 闸门，零 HTTP。
 *
 * dryRun=false 且无/错 confirm ⇒ VALIDATION；confirm 精确匹配 ⇒ 放行到 NOT_IMPLEMENTED
 * （apply 属 194b）。任何一条都在 makeClient 之前判定，故本文件不触碰配置/daemon。
 */
import { describe, expect, it } from "vitest";

import { OneDevError } from "../src/client.js";
import {
	normalizeMigrateParams,
	requiredConfirm,
	resolveMigrateGate,
} from "../src/tools/migrate.js";

function validationMessage(fn: () => unknown): string {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(OneDevError);
		expect((err as OneDevError).code).toBe("VALIDATION");
		return (err as OneDevError).message;
	}
	throw new Error("expected VALIDATION, got success");
}

describe("migrate 参数归一（零 HTTP）", () => {
	it("issue 默认：scope=issue / mode=copy / dryRun=true / includeAttachments=true / refs 单串归一为数组", () => {
		const r = normalizeMigrateParams({ refs: "src/proj#196", targetProject: "dst/proj" });
		expect(r).toMatchObject({
			scope: "issue",
			mode: "copy",
			refs: ["src/proj#196"],
			targetProject: "dst/proj",
			deleteSource: false,
			dryRun: true,
			includeAttachments: true,
		});
	});

	it("issue 必填：refs 非空 + targetProject；mode=relocate 允许", () => {
		expect(
			validationMessage(() => normalizeMigrateParams({ targetProject: "dst/proj" }))
		).toContain("refs");
		expect(
			validationMessage(() => normalizeMigrateParams({ refs: [], targetProject: "dst/proj" }))
		).toContain("refs");
		expect(validationMessage(() => normalizeMigrateParams({ refs: "#196" }))).toContain(
			"targetProject"
		);
		expect(
			normalizeMigrateParams({ refs: "#196", targetProject: "dst/proj", mode: "relocate" }).mode
		).toBe("relocate");
	});

	it("issue scope 拒绝 comment 专属参数（不静默忽略）", () => {
		const base = { refs: "#196", targetProject: "dst/proj" };
		expect(validationMessage(() => normalizeMigrateParams({ ...base, commentIds: [1] }))).toContain(
			"commentIds"
		);
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, targetRef: "dst/proj#1" }))
		).toContain("targetRef");
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, deleteSource: true }))
		).toContain("deleteSource");
		expect(validationMessage(() => normalizeMigrateParams({ ...base, tombstone: true }))).toContain(
			"tombstone"
		);
	});

	it("comment scope：恰一条源 ref + targetRef + 非空 commentIds；mode=relocate 拒绝", () => {
		const base = {
			scope: "comment",
			refs: "src/proj#196",
			targetRef: "dst/proj#500",
			commentIds: [9001],
		};
		expect(normalizeMigrateParams(base).commentIds).toEqual([9001]);
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, refs: ["a#1", "a#2"] }))
		).toContain("一条");
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, targetRef: undefined }))
		).toContain("targetRef");
		expect(validationMessage(() => normalizeMigrateParams({ ...base, commentIds: [] }))).toContain(
			"commentIds"
		);
		expect(validationMessage(() => normalizeMigrateParams({ ...base, commentIds: [0] }))).toContain(
			"commentIds"
		);
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, mode: "relocate" }))
		).toContain("relocate");
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, targetProject: "x" }))
		).toContain("targetProject");
	});

	it("comment scope tombstone：默认 false；tombstone:true 必须配 deleteSource:true", () => {
		const base = {
			scope: "comment",
			refs: "src/proj#196",
			targetRef: "dst/proj#500",
			commentIds: [9001],
		};
		expect(normalizeMigrateParams(base).tombstone).toBe(false);
		expect(normalizeMigrateParams({ ...base, deleteSource: true, tombstone: true }).tombstone).toBe(
			true
		);
		expect(validationMessage(() => normalizeMigrateParams({ ...base, tombstone: true }))).toContain(
			"tombstone"
		);
		expect(
			validationMessage(() => normalizeMigrateParams({ ...base, tombstone: "yes" }))
		).toContain("tombstone");
	});
});

describe("migrate confirm 闸门（dryRun=false 的唯一入口）", () => {
	it("requiredConfirm：issue=targetProject，comment=targetRef", () => {
		expect(requiredConfirm(normalizeMigrateParams({ refs: "#1", targetProject: "dst/proj" }))).toBe(
			"dst/proj"
		);
		expect(
			requiredConfirm(
				normalizeMigrateParams({
					scope: "comment",
					refs: "src/proj#1",
					targetRef: "dst/proj#9",
					commentIds: [2],
				})
			)
		).toBe("dst/proj#9");
	});

	it("dryRun=true ⇒ 放行（confirm 无关）", () => {
		const gate = resolveMigrateGate(
			normalizeMigrateParams({ refs: "#1", targetProject: "dst/proj", dryRun: true })
		);
		expect(gate.dryRun).toBe(true);
	});

	it("dryRun=false 且无 confirm ⇒ VALIDATION（点名期望值）", () => {
		const msg = validationMessage(() =>
			resolveMigrateGate(
				normalizeMigrateParams({ refs: "#1", targetProject: "dst/proj", dryRun: false })
			)
		);
		expect(msg).toContain("confirm");
		expect(msg).toContain("dst/proj");
	});

	it("dryRun=false 且 confirm 不匹配 ⇒ VALIDATION；精确匹配 ⇒ 放行（apply 层再拒 NOT_IMPLEMENTED）", () => {
		expect(
			validationMessage(() =>
				resolveMigrateGate(
					normalizeMigrateParams({
						refs: "#1",
						targetProject: "dst/proj",
						dryRun: false,
						confirm: "dst",
					})
				)
			)
		).toContain("confirm");
		const gate = resolveMigrateGate(
			normalizeMigrateParams({
				refs: "#1",
				targetProject: "dst/proj",
				dryRun: false,
				confirm: "dst/proj",
			})
		);
		expect(gate).toEqual({ dryRun: false, confirmTarget: "dst/proj" });
	});
});
