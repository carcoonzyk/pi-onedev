/**
 * 工具注册：`onedev_migrate`（pi-onedev#195 / 194a + 194b）。
 *
 * 两条通道：`dryRun:true`（默认）走只读计划；`dryRun:false` 必须先过 confirm，再进
 * apply（建单/评论/附件/链接/状态/relocate 或评论搬运）。
 * 参数归一与 confirm 闸门都是**纯函数**（零 HTTP、零 client），便于零配置测试。
 *
 * 🔴 附件中转：apply 需要把字节在本地落一次（#192 的下载只回落盘描述），中转目录用
 * `mkdtemp` 建在系统临时根下，finally 里整目录删除——工具不把临时文件留在仓库或用户目录。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { OneDevError } from "../client.js";
import { migrateApply } from "../migrate/apply.js";
import type { MigrateRequest } from "../migrate/plan.js";
import { migrateDryRun } from "../migrate/plan.js";
import { assertParamFace } from "../runtime/param-face.js";
import { StringEnum, accountParam } from "../tool-params.js";
import { BASE_OUTPUT_SCHEMA, makeClient, run, stateConfig } from "../tool-runtime.js";

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** 写入前必须精确匹配的确认串：issue=targetProject，comment=targetRef。 */
export function requiredConfirm(request: MigrateRequest): string {
	const target = request.scope === "issue" ? request.targetProject : request.targetRef;
	if (target === undefined || target.length === 0) {
		throw validation(
			`${request.scope} scope 缺少确认目标（issue=targetProject / comment=targetRef）`,
			"确认串就是写入目标本身；没有目标就没有可确认的写入"
		);
	}
	return target;
}

function refsOf(raw: unknown): string[] {
	if (typeof raw === "string") return [raw.trim()];
	if (Array.isArray(raw) && raw.every((v) => typeof v === "string")) {
		return raw.map((v) => (v as string).trim());
	}
	return [];
}

function integersOf(raw: unknown, field: string): number[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw validation(`${field} 必须是非空整数数组`, "例如 commentIds:[9001,9002]");
	}
	const out: number[] = [];
	for (const v of raw) {
		const n = Number(v);
		if (!Number.isSafeInteger(n) || n <= 0) {
			throw validation(
				`${field} 里的 ${JSON.stringify(v)} 不是正整数评论 id`,
				"评论 id 来自 comment list 的 brief.id"
			);
		}
		out.push(n);
	}
	return out;
}

/** 参数归一（纯函数，零 HTTP）。形状错误 ⇒ VALIDATION；不猜意图。 */
export function normalizeMigrateParams(raw: unknown): MigrateRequest {
	const p = (raw ?? {}) as Record<string, unknown>;
	const scope = p.scope === undefined ? "issue" : p.scope;
	if (scope !== "issue" && scope !== "comment") {
		throw validation(
			`scope 只接受 "issue" | "comment"（实际 ${JSON.stringify(p.scope)}）`,
			"默认 issue"
		);
	}
	const refs = refsOf(p.refs);
	if (refs.length === 0 || refs.some((r) => r.length === 0)) {
		throw validation(
			"refs 必须是非空字符串或字符串数组",
			'例如 refs:"proj#12" 或 refs:["proj#12"]'
		);
	}
	if (p.project !== undefined && typeof p.project !== "string") {
		throw validation("project 必须是字符串", "裸引用（#12/12）需要项目作用域");
	}
	if (p.dryRun !== undefined && typeof p.dryRun !== "boolean") {
		throw validation("dryRun 必须是布尔值", "默认 true；写入需 false + confirm");
	}
	if (p.includeAttachments !== undefined && typeof p.includeAttachments !== "boolean") {
		throw validation("includeAttachments 必须是布尔值", "默认 true");
	}
	if (p.tombstone !== undefined && typeof p.tombstone !== "boolean") {
		throw validation(
			"tombstone 必须是布尔值",
			"默认 false（不写墓碑）；true 时先写墓碑再硬删，需 deleteSource:true"
		);
	}
	if (p.confirm !== undefined && typeof p.confirm !== "string") {
		throw validation(
			"confirm 必须是字符串",
			"写入确认串 = issue 的 targetProject / comment 的 targetRef"
		);
	}
	const base = {
		refs,
		...(typeof p.project === "string" ? { project: p.project.trim() } : {}),
		deleteSource: false,
		tombstone: false,
		dryRun: p.dryRun === undefined ? true : p.dryRun,
		includeAttachments: p.includeAttachments === undefined ? true : p.includeAttachments,
		...(typeof p.confirm === "string" ? { confirm: p.confirm } : {}),
	};
	if (scope === "issue") {
		if (p.commentIds !== undefined) throw onlyFor("commentIds", "comment");
		if (p.targetRef !== undefined) throw onlyFor("targetRef", "comment");
		if (p.deleteSource !== undefined) throw onlyFor("deleteSource", "comment scope");
		if (p.tombstone !== undefined) throw onlyFor("tombstone", "comment scope");
		if (typeof p.targetProject !== "string" || p.targetProject.trim().length === 0) {
			throw validation("issue scope 需要 targetProject", '例如 targetProject:"dst/proj"');
		}
		const mode = p.mode === undefined ? "copy" : p.mode;
		if (mode !== "copy" && mode !== "relocate") {
			throw validation(
				`mode 只接受 "copy" | "relocate"（实际 ${JSON.stringify(p.mode)}）`,
				"默认 copy"
			);
		}
		return { ...base, scope: "issue", mode, targetProject: p.targetProject.trim() };
	}
	if (refs.length !== 1) {
		throw validation("comment scope 的 refs 必须恰好一条源工单引用", '例如 refs:"src/proj#12"');
	}
	if (p.targetProject !== undefined) throw onlyFor("targetProject", "issue");
	if (typeof p.targetRef !== "string" || p.targetRef.trim().length === 0) {
		throw validation("comment scope 需要 targetRef", '例如 targetRef:"dst/proj#9"');
	}
	if (p.mode === "relocate") {
		throw validation("mode:relocate 只用于 issue scope", "跨工单搬评论没有源单退役语义");
	}
	if (p.mode !== undefined && p.mode !== "copy") {
		throw validation(
			`mode 只接受 "copy"（comment scope 实际 ${JSON.stringify(p.mode)}）`,
			"默认 copy"
		);
	}
	const tombstone = p.tombstone === true;
	if (tombstone && p.deleteSource !== true) {
		throw validation(
			"tombstone:true 需要 deleteSource:true（不硬删就没有墓碑可言）",
			"默认 false 不写墓碑；只在复制后硬删源评论时可选墓碑"
		);
	}
	return {
		...base,
		scope: "comment",
		mode: "copy",
		targetRef: p.targetRef.trim(),
		commentIds: integersOf(p.commentIds, "commentIds"),
		deleteSource: p.deleteSource === true,
		tombstone,
	};
}

function onlyFor(field: string, scope: string): OneDevError {
	return validation(
		`${field} 只用于 ${scope} scope（当前不是）`,
		"静默忽略参数会让调用方以为生效了；请按 scope 只传对应参数"
	);
}

export interface MigrateGate {
	dryRun: boolean;
	/** confirm 校验通过的写入目标（dryRun=false 时非空）。 */
	confirmTarget?: string;
}

/** confirm 闸门（纯函数）：dryRun=false 且 confirm 缺失/不匹配 ⇒ VALIDATION。 */
export function resolveMigrateGate(request: MigrateRequest): MigrateGate {
	if (request.dryRun) return { dryRun: true };
	const expected = requiredConfirm(request);
	if (request.confirm === undefined) {
		throw validation(
			`dryRun:false 必须提供 confirm:${JSON.stringify(expected)}（缺失 ⇒ 零写入）`,
			"confirm 精确匹配目标串才会进入写入闸门"
		);
	}
	if (request.confirm !== expected) {
		throw validation(
			`confirm 不匹配：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(request.confirm)}（零写入）`,
			"confirm 是防误写的精确串，不是布尔开关"
		);
	}
	return { dryRun: false, confirmTarget: expected };
}

export function registerMigrateTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_migrate",
		label: "OneDev Migrate",
		description:
			"onedev_migrate(...) — 工单/评论迁移：dry-run 计划与确认写入。保真度：零损失=标题/正文/confidential/字段/评论正文/原作者(admin token)/链接/附件字节/父子树/迭代排期(同 fork root)/预估工时(time tracking 可见)/状态；降级=编号/提交时间/提交人/评论时间/评论编辑历史/变更历史/工作日志；不可得=movedTo stub/原子性。引用：集合内 #N 改写为新号、集合外与类型化引用限定为 {project}#{N}，绝不裸号落目标项目；规格缺失只报告不自动创建。dryRun 默认 true（零写入计划）；写入需 dryRun:false + confirm 与解析出的 targetProject|targetRef 精确相等。写入顺序：读快照→幂等预检(marker 复用)→建单(含迭代排期/预估工时)→附件→引用改写→评论(按 (date,id) 升序、管理员 token 保原作者)→链接(同 (source,target,specId) 已有边跳过)→状态一次→provenance→relocate(关源单+指针评论，永不删除源单)。跨 fork root 的迭代与不可见的预估工时只报告不写；附件单个失败记 attachmentFailures 不中断。comment scope 的 deleteSource:true 即复制后硬删源评论（无环境门）；墓碑默认不写（tombstone 默认 false），仅 tombstone:true 时先写墓碑评论再硬删（墓碑含被删 id/作者/时间，不含原文）；tombstone:true 必须配 deleteSource:true。",
		promptSnippet: "OneDev migrate: dry-run plan, apply on confirm",
		// pi-onedev#200：经应用抽屉按需露出（不常驻系统提示词）。
		exposure: "deferred",
		parameters: Type.Object({
			scope: Type.Optional(
				StringEnum(["issue", "comment"], { description: "迁移对象；默认 issue" })
			),
			mode: Type.Optional(
				StringEnum(["copy", "relocate"], {
					description: "issue scope：copy(默认) | relocate(复制后退役源单，永不删源单)",
				})
			),
			refs: Type.Optional(
				Type.Union([Type.String(), Type.Array(Type.String())], {
					description: "源引用：issue scope 为一张或多张；comment scope 恰为一条源工单引用",
				})
			),
			targetProject: Type.Optional(
				Type.String({ description: "issue scope：目标项目完整扁平路径" })
			),
			project: Type.Optional(
				Type.String({ description: "裸引用（#12/12）的项目作用域；完整 projectPath#N 可省" })
			),
			commentIds: Type.Optional(
				Type.Array(Type.Number(), { description: "comment scope：要迁移的评论 id 列表" })
			),
			targetRef: Type.Optional(Type.String({ description: "comment scope：目标工单引用" })),
			deleteSource: Type.Optional(
				Type.Boolean({
					description: "comment scope：复制后直接硬删源评论（不再需要环境门）",
				})
			),
			tombstone: Type.Optional(
				Type.Boolean({
					description:
						"comment scope：仅 deleteSource:true 时可传；默认 false 不写墓碑，true 时先写墓碑评论再硬删",
					default: false,
				})
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description: "默认 true（零写入计划）；false 需 confirm 精确匹配",
					default: true,
				})
			),
			includeAttachments: Type.Optional(
				Type.Boolean({
					description: "默认 true：正文/评论附件一并列入迁移计划",
					default: true,
				})
			),
			confirm: Type.Optional(
				Type.String({ description: "写入确认串：issue=targetProject 原值，comment=targetRef 原值" })
			),
			account: accountParam(),
		}),
		outputSchema: BASE_OUTPUT_SCHEMA,
		async execute(_id, params, signal) {
			return run(async () => {
				// 参数面硬校验（pi-onedev#216 ②）：未知键一律零 HTTP VALIDATION。
				assertParamFace("onedev_migrate", params);
				const request = normalizeMigrateParams(params);
				const gate = resolveMigrateGate(request);
				const cli = await makeClient(params.account, signal);
				if (gate.dryRun) {
					const report = await migrateDryRun(cli, request);
					return JSON.stringify(report, null, 2);
				}
				const workDir = await mkdtemp(join(tmpdir(), "pi-onedev-migrate-"));
				try {
					const result = await migrateApply(cli, request, {
						workDir,
						...(request.scope === "issue"
							? { closedState: stateConfig().closedStates[0] ?? "Closed" }
							: {}),
					});
					return JSON.stringify(result, null, 2);
				} finally {
					await rm(workDir, { recursive: true, force: true });
				}
			});
		},
	});
}
