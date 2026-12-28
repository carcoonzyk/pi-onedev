/**
 * onedev_settings 参数契约（pi-onedev#267）：纯函数归一 + 三层闸门 + 快照指纹，零 HTTP。
 *
 * 三层闸门：dryRun:true（默认只读）→ confirm 精确匹配 project:branch → 环境门控
 * PI_ONEDEV_ALLOW_SETTINGS_WRITE（默认关闭）；apply 还需 dryRun 快照（防并发）。
 */
import { describe, expect, it } from "vitest";

import { OneDevError } from "../src/client.js";
import {
	SETTINGS_WRITE_ENABLE_ENV,
	normalizeSettingsParams,
	requiredSettingsConfirm,
	resolveSettingsGate,
	settingSnapshot,
} from "../src/settings.js";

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

describe("settings 参数归一（零 HTTP）", () => {
	it("默认 dryRun=true；project/branch/jobNames 归一，requireStrictBuilds 可选", () => {
		const r = normalizeSettingsParams({
			project: " demo/proj ",
			branch: " main ",
			jobNames: ["build", "test"],
		});
		expect(r).toEqual({
			project: "demo/proj",
			branch: "main",
			jobNames: ["build", "test"],
			dryRun: true,
		});
		expect(
			normalizeSettingsParams({
				project: "demo/proj",
				branch: "main",
				requireStrictBuilds: false,
			})
		).toEqual({
			project: "demo/proj",
			branch: "main",
			requireStrictBuilds: false,
			dryRun: true,
		});
	});

	it("project / branch 必填非空；jobNames 与 requireStrictBuilds 至少给一个", () => {
		expect(
			validationMessage(() => normalizeSettingsParams({ branch: "main", jobNames: [] }))
		).toContain("project");
		expect(
			validationMessage(() => normalizeSettingsParams({ project: "demo/proj", jobNames: [] }))
		).toContain("branch");
		const msg = validationMessage(() =>
			normalizeSettingsParams({ project: "demo/proj", branch: "main" })
		);
		expect(msg).toContain("jobNames");
		expect(msg).toContain("requireStrictBuilds");
	});

	it("jobNames 必须是字符串数组（空数组合法=清空必跑构建）；元素不得为空串", () => {
		expect(
			normalizeSettingsParams({ project: "p", branch: "main", jobNames: [] }).jobNames
		).toEqual([]);
		expect(
			validationMessage(() =>
				normalizeSettingsParams({ project: "p", branch: "main", jobNames: "build" })
			)
		).toContain("jobNames");
		expect(
			validationMessage(() =>
				normalizeSettingsParams({ project: "p", branch: "main", jobNames: ["build", ""] })
			)
		).toContain("jobNames");
		expect(
			validationMessage(() =>
				normalizeSettingsParams({ project: "p", branch: "main", jobNames: [1] })
			)
		).toContain("jobNames");
	});

	it("布尔/字符串形状错误 ⇒ VALIDATION（不猜意图）", () => {
		const base = { project: "p", branch: "main", jobNames: ["build"] };
		expect(validationMessage(() => normalizeSettingsParams({ ...base, dryRun: "yes" }))).toContain(
			"dryRun"
		);
		expect(
			validationMessage(() => normalizeSettingsParams({ ...base, requireStrictBuilds: "true" }))
		).toContain("requireStrictBuilds");
		expect(validationMessage(() => normalizeSettingsParams({ ...base, confirm: true }))).toContain(
			"confirm"
		);
		expect(validationMessage(() => normalizeSettingsParams({ ...base, snapshot: 12 }))).toContain(
			"snapshot"
		);
	});
});

describe("settings 三层闸门（纯函数，零 HTTP）", () => {
	const base = { project: "demo/proj", branch: "main", jobNames: ["build"] };

	it("requiredSettingsConfirm = project:branch（精确串）", () => {
		expect(requiredSettingsConfirm(normalizeSettingsParams(base))).toBe("demo/proj:main");
	});

	it("第一层：dryRun=true（默认）放行，confirm / env / snapshot 都无关", () => {
		const gate = resolveSettingsGate(normalizeSettingsParams(base), {});
		expect(gate).toEqual({ dryRun: true });
	});

	it("第二层：dryRun=false 且 confirm 缺失/不匹配 ⇒ VALIDATION（点名期望串）", () => {
		const missing = validationMessage(() =>
			resolveSettingsGate(normalizeSettingsParams({ ...base, dryRun: false }), {
				[SETTINGS_WRITE_ENABLE_ENV]: "1",
			})
		);
		expect(missing).toContain("confirm");
		expect(missing).toContain("demo/proj:main");
		const mismatch = validationMessage(() =>
			resolveSettingsGate(
				normalizeSettingsParams({ ...base, dryRun: false, confirm: "demo/proj:dev" }),
				{ [SETTINGS_WRITE_ENABLE_ENV]: "1" }
			)
		);
		expect(mismatch).toContain("confirm");
		expect(mismatch).toContain("demo/proj:main");
	});

	it("第三层：环境门控默认关闭（只认 1 / true），关闭时 VALIDATION 且点名环境变量", () => {
		for (const env of [
			{},
			{ [SETTINGS_WRITE_ENABLE_ENV]: "0" },
			{ [SETTINGS_WRITE_ENABLE_ENV]: "yes" },
		]) {
			const msg = validationMessage(() =>
				resolveSettingsGate(
					normalizeSettingsParams({
						...base,
						dryRun: false,
						confirm: "demo/proj:main",
						snapshot: "a".repeat(64),
					}),
					env
				)
			);
			expect(msg).toContain(SETTINGS_WRITE_ENABLE_ENV);
			expect(msg).toContain("关闭");
		}
		for (const value of ["1", "true"]) {
			expect(
				resolveSettingsGate(
					normalizeSettingsParams({
						...base,
						dryRun: false,
						confirm: "demo/proj:main",
						snapshot: "a".repeat(64),
					}),
					{ [SETTINGS_WRITE_ENABLE_ENV]: value }
				)
			).toEqual({ dryRun: false, confirmTarget: "demo/proj:main" });
		}
	});

	it("apply 还需 dryRun 快照（缺 ⇒ VALIDATION，过闸前拦截）", () => {
		const msg = validationMessage(() =>
			resolveSettingsGate(
				normalizeSettingsParams({ ...base, dryRun: false, confirm: "demo/proj:main" }),
				{ [SETTINGS_WRITE_ENABLE_ENV]: "1" }
			)
		);
		expect(msg).toContain("snapshot");
		expect(msg).toContain("dryRun");
	});
});

describe("settingSnapshot：规范化指纹（键序无关、值变必变）", () => {
	it("同一份 setting 键序不同 ⇒ 同一指纹（64 位 hex）", () => {
		const a = { b: 1, a: { y: [1, 2], x: "v" } };
		const b = { a: { x: "v", y: [1, 2] }, b: 1 };
		const snapA = settingSnapshot(a);
		expect(snapA).toMatch(/^[0-9a-f]{64}$/);
		expect(settingSnapshot(b)).toBe(snapA);
	});

	it("嵌套值/数组顺序变化 ⇒ 指纹变化（数组顺序保持语义）", () => {
		expect(settingSnapshot({ a: [1, 2] })).not.toBe(settingSnapshot({ a: [2, 1] }));
		expect(settingSnapshot({ a: { b: 1 } })).not.toBe(settingSnapshot({ a: { b: 2 } }));
	});
});
