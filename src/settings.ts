/**
 * onedev_settings 业务层（pi-onedev#267）：分支保护读-改-写。
 *
 * 唯一写路径：`GET /projects/{projectId}/setting` → 规范化快照 → 只 splice
 * `branchProtections` 内目标 pattern 的 `jobNames` / `requireStrictBuilds` →
 * `POST /projects/{projectId}/setting`（整包覆盖）→ 回读校验。
 *
 * 三层闸门（纯函数、零 HTTP，必须在 makeClient 之前过）：
 *   1. `dryRun:true`（默认）只读计划；
 *   2. `dryRun:false` 需 `confirm === "<project>:<branch>"` 精确匹配；
 *   3. 环境门控 `PI_ONEDEV_ALLOW_SETTINGS_WRITE` 默认关闭（只认 `1` / `true`）。
 *
 * 并发与失败面：apply 需带 dryRun 快照（`snapshot` 指纹）；与 apply 时 GET 到的
 * setting 不一致 ⇒ `CONFLICT` 且零 POST；写后回读不一致 ⇒ `CONFLICT`。
 */
import { createHash } from "node:crypto";

import type { OneDevClient } from "./client.js";
import { OneDevError } from "./client.js";
import { resolveProject } from "./projects.js";

/** 开启写面的环境变量名（只认 `"1"` / `"true"`，与评论删除门同口径）。 */
export const SETTINGS_WRITE_ENABLE_ENV = "PI_ONEDEV_ALLOW_SETTINGS_WRITE";

export interface SettingsRequest {
	project: string;
	branch: string;
	jobNames?: string[];
	requireStrictBuilds?: boolean;
	dryRun: boolean;
	confirm?: string;
	snapshot?: string;
}

export interface SettingsGate {
	dryRun: boolean;
	/** dryRun=false 时通过 confirm 校验的精确目标串（`project:branch`）。 */
	confirmTarget?: string;
}

type JsonObject = Record<string, unknown>;

interface ProtectionPlan {
	found: boolean;
	before: JsonObject | null;
	after: JsonObject;
	changes: Record<string, { from: unknown; to: unknown }>;
	changed: boolean;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

function conflict(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "CONFLICT", hint });
}

/** confirm 的精确目标串：`project:branch`。 */
export function requiredSettingsConfirm(request: SettingsRequest): string {
	return `${request.project}:${request.branch}`;
}

/** 参数归一（纯函数，零 HTTP）：形状错误 ⇒ VALIDATION，不猜意图。 */
export function normalizeSettingsParams(raw: unknown): SettingsRequest {
	const p = (raw ?? {}) as Record<string, unknown>;
	if (typeof p.project !== "string" || p.project.trim().length === 0) {
		throw validation("project 必填且为非空字符串", '例如 project:"demo/proj"');
	}
	if (typeof p.branch !== "string" || p.branch.trim().length === 0) {
		throw validation("branch 必填且为非空字符串（分支保护 pattern）", '例如 branch:"main"');
	}
	if (p.jobNames !== undefined) {
		if (!Array.isArray(p.jobNames) || p.jobNames.some((v) => typeof v !== "string")) {
			throw validation(
				"jobNames 必须是字符串数组（可为空数组表示清空必跑构建）",
				'例如 jobNames:["build","test"]'
			);
		}
		if (p.jobNames.some((v) => (v as string).trim().length === 0)) {
			throw validation("jobNames 的每一项都必须是非空字符串", "空串不是合法 job 名");
		}
	}
	if (p.requireStrictBuilds !== undefined && typeof p.requireStrictBuilds !== "boolean") {
		throw validation("requireStrictBuilds 必须是布尔值", "true / false");
	}
	if (p.jobNames === undefined && p.requireStrictBuilds === undefined) {
		throw validation(
			"至少要给 jobNames 或 requireStrictBuilds 之一（没有可改写字段的请求不是合法计划）",
			'例如 jobNames:["build"] 或 requireStrictBuilds:true'
		);
	}
	if (p.dryRun !== undefined && typeof p.dryRun !== "boolean") {
		throw validation("dryRun 必须是布尔值", "默认 true；写入需 false + confirm + snapshot");
	}
	if (p.confirm !== undefined && typeof p.confirm !== "string") {
		throw validation("confirm 必须是字符串", '精确串 "project:branch"');
	}
	if (p.snapshot !== undefined && typeof p.snapshot !== "string") {
		throw validation("snapshot 必须是字符串", "来自 dryRun:true 报告的 snapshot 指纹");
	}
	const jobNames =
		p.jobNames === undefined ? undefined : (p.jobNames as string[]).map((v) => v.trim());
	return {
		project: p.project.trim(),
		branch: p.branch.trim(),
		...(jobNames === undefined ? {} : { jobNames }),
		...(p.requireStrictBuilds === undefined ? {} : { requireStrictBuilds: p.requireStrictBuilds }),
		dryRun: p.dryRun === undefined ? true : p.dryRun,
		...(typeof p.confirm === "string" ? { confirm: p.confirm } : {}),
		...(typeof p.snapshot === "string" ? { snapshot: p.snapshot } : {}),
	};
}

/** 三层闸门（纯函数）：dryRun 默认 → confirm 精确匹配 → 环境门控；apply 还需快照。 */
export function resolveSettingsGate(
	request: SettingsRequest,
	env: NodeJS.ProcessEnv = process.env
): SettingsGate {
	if (request.dryRun) return { dryRun: true };
	const expected = requiredSettingsConfirm(request);
	if (request.confirm === undefined) {
		throw validation(
			`dryRun:false 必须提供 confirm:${JSON.stringify(expected)}（缺失 ⇒ 零写入）`,
			"confirm 精确匹配 project:branch 才会进入写入闸门"
		);
	}
	if (request.confirm !== expected) {
		throw validation(
			`confirm 不匹配：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(request.confirm)}（零写入）`,
			"confirm 是防误写的精确串，不是布尔开关"
		);
	}
	const enabled = env[SETTINGS_WRITE_ENABLE_ENV];
	if (enabled !== "1" && enabled !== "true") {
		throw validation(
			`分支保护写入默认关闭（环境门控）：要开启请显式设 ${SETTINGS_WRITE_ENABLE_ENV}=1（当前 ${JSON.stringify(enabled)}）`,
			"写入会整包覆盖项目 setting；开启前先跑 dryRun:true 核对计划与快照"
		);
	}
	if (request.snapshot === undefined || request.snapshot.trim().length === 0) {
		throw validation(
			"dryRun:false 必须提供 dryRun:true 返回的 snapshot 指纹（防并发覆盖）",
			"先跑 dryRun:true 取 snapshot，再连同 confirm 一起 apply；setting 变化后需重跑 dryRun"
		);
	}
	return { dryRun: false, confirmTarget: expected };
}

function canonicalize(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
	const obj = value as JsonObject;
	const keys = Object.keys(obj).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

/** 整个 setting 文档的规范化指纹（键序无关 sha256；并发比对用）。 */
export function settingSnapshot(setting: unknown): string {
	return createHash("sha256").update(canonicalize(setting)).digest("hex");
}

/** 项目 setting 端点的唯一格式化入口（读写同一路径，防两处模板拼漂移）。 */
function settingPath(projectId: number): string {
	return `/projects/${projectId}/setting`;
}

function splitPatterns(branches: unknown): string[] {
	return typeof branches === "string" ? branches.split(/\s+/).filter(Boolean) : [];
}

function locateIndex(protections: JsonObject[], branch: string): number {
	return protections.findIndex((entry) => splitPatterns(entry.branches).includes(branch));
}

function asSettingObject(raw: unknown): JsonObject {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new OneDevError(
			"GET /projects/{id}/setting 返回的不是对象，无法安全读-改-写",
			undefined,
			true,
			{
				code: "UPSTREAM",
				hint: "服务端 setting 形状异常；拒绝在不可信形状上整包 POST",
			}
		);
	}
	const doc = structuredClone(raw) as JsonObject;
	if (doc.branchProtections === undefined) doc.branchProtections = [];
	if (!Array.isArray(doc.branchProtections)) {
		throw new OneDevError("GET setting 的 branchProtections 不是数组，拒绝改写", undefined, true, {
			code: "UPSTREAM",
			hint: "整包覆盖前必须确认 branchProtections 是数组；形状不符时零写入",
		});
	}
	return doc;
}

function newProtection(branch: string, request: SettingsRequest): JsonObject {
	return {
		enabled: true,
		branches: branch,
		userMatch: "anyone",
		preventForcedPush: true,
		preventDeletion: true,
		preventCreation: true,
		commitSignatureRequired: false,
		disallowedFileTypes: [],
		jobNames: request.jobNames === undefined ? [] : [...request.jobNames],
		fileProtections: [],
		requireStrictBuilds: request.requireStrictBuilds === true,
	};
}

/** 计算 splice 计划：只动目标 pattern 的 jobNames / requireStrictBuilds，其余原样。 */
function planBranchProtection(
	raw: unknown,
	request: SettingsRequest
): { setting: JsonObject; plan: ProtectionPlan } {
	const setting = asSettingObject(raw);
	const protections = setting.branchProtections as JsonObject[];
	const index = locateIndex(protections, request.branch);
	if (index < 0) {
		const after = newProtection(request.branch, request);
		protections.push(after);
		const changes: ProtectionPlan["changes"] = {};
		if (request.jobNames !== undefined)
			changes.jobNames = { from: null, to: [...request.jobNames] };
		if (request.requireStrictBuilds !== undefined)
			changes.requireStrictBuilds = { from: null, to: request.requireStrictBuilds };
		return {
			setting,
			plan: { found: false, before: null, after, changes, changed: true },
		};
	}
	const before = protections[index] as JsonObject;
	const after = structuredClone(before);
	const changes: ProtectionPlan["changes"] = {};
	if (request.jobNames !== undefined) {
		const next = [...request.jobNames];
		if (canonicalize(before.jobNames) !== canonicalize(next)) {
			changes.jobNames = {
				from: before.jobNames === undefined ? null : before.jobNames,
				to: next,
			};
		}
		after.jobNames = next;
	}
	if (request.requireStrictBuilds !== undefined) {
		const prev = before.requireStrictBuilds === true;
		if (prev !== request.requireStrictBuilds) {
			changes.requireStrictBuilds = { from: prev, to: request.requireStrictBuilds };
		}
		after.requireStrictBuilds = request.requireStrictBuilds;
	}
	protections[index] = after;
	return {
		setting,
		plan: {
			found: true,
			before: structuredClone(before),
			after,
			changes,
			changed: Object.keys(changes).length > 0,
		},
	};
}

async function resolveTarget(
	cli: OneDevClient,
	request: SettingsRequest
): Promise<{ projectId: number; projectPath: string }> {
	const project = await resolveProject(cli, request.project);
	return { projectId: project.id, projectPath: project.path };
}

function assertReadback(raw: unknown, plan: ProtectionPlan, request: SettingsRequest): void {
	const doc =
		raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonObject) : {};
	const protections = Array.isArray(doc.branchProtections)
		? (doc.branchProtections as JsonObject[])
		: [];
	const index = locateIndex(protections, request.branch);
	if (index < 0) {
		throw conflict(
			`写后回读找不到目标分支保护（branch=${JSON.stringify(request.branch)}）；回读与计划不一致`,
			"setting 可能被并发覆盖或服务端未接受该分支保护；请重跑 dryRun 核对"
		);
	}
	const actual = protections[index] as JsonObject;
	const expected = plan.after;
	const equal = plan.found
		? canonicalize(actual) === canonicalize(expected)
		: actual.enabled === true &&
			actual.branches === request.branch &&
			canonicalize(actual.jobNames) === canonicalize(expected.jobNames) &&
			actual.requireStrictBuilds === expected.requireStrictBuilds;
	if (!equal) {
		throw conflict(
			`写后回读不一致（branch=${JSON.stringify(request.branch)}）：服务端实际值与计划不同`,
			"整包 POST 后必须回读校验；不一致时不重试覆写，请重跑 dryRun 查看当前状态"
		);
	}
}

export async function settingsDryRun(
	cli: OneDevClient,
	request: SettingsRequest
): Promise<Record<string, unknown>> {
	if (!request.dryRun) {
		throw validation(
			"settingsDryRun 只处理 dryRun:true",
			"写入走 dryRun:false + confirm + snapshot"
		);
	}
	const { projectId, projectPath } = await resolveTarget(cli, request);
	const raw = await cli.get<unknown>(settingPath(projectId));
	const snapshot = settingSnapshot(raw);
	const { plan } = planBranchProtection(raw, request);
	return {
		mode: "dryRun",
		project: projectPath,
		projectId,
		branch: request.branch,
		snapshot,
		matched: plan.found,
		before: plan.before,
		after: plan.after,
		changes: plan.changes,
		writes: { performed: 0, planned: plan.changed ? 1 : 0 },
	};
}

export async function settingsApply(
	cli: OneDevClient,
	request: SettingsRequest
): Promise<Record<string, unknown>> {
	if (request.dryRun) {
		throw validation("settingsApply 只处理 dryRun:false", "只读计划走 dryRun:true");
	}
	const { projectId, projectPath } = await resolveTarget(cli, request);
	const path = settingPath(projectId);
	const raw = await cli.get<unknown>(path);
	const snapshotBefore = settingSnapshot(raw);
	if (request.snapshot !== snapshotBefore) {
		throw conflict(
			`setting 快照已变化（并发写？）：dryRun 快照 ${String(request.snapshot)} ≠ 当前 ${snapshotBefore}；请重跑 dryRun 取新快照`,
			"apply 前比对 dryRun 快照；不一致时零写入，绝不覆盖他人改动"
		);
	}
	const { setting, plan } = planBranchProtection(raw, request);
	if (plan.changed) await cli.post(path, setting);
	const readback = await cli.get<unknown>(path);
	assertReadback(readback, plan, request);
	const snapshotAfter = settingSnapshot(readback);
	return {
		mode: "apply",
		project: projectPath,
		projectId,
		branch: request.branch,
		matched: plan.found,
		snapshotBefore,
		snapshotAfter,
		before: plan.before,
		after: plan.after,
		changes: plan.changes,
		applied: plan.changed,
		writes: { performed: plan.changed ? 1 : 0, planned: plan.changed ? 1 : 0 },
		readback: { verified: true, snapshot: snapshotAfter },
	};
}
