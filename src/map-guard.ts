/**
 * Map Guard: protects Wayfinder map issues from being inadvertently closed
 * by OneDev server-side workflow rules when all Sub Issues are closed.
 *
 * Spec (pi-onedev#153 — 判据锚在**字段**，不看标题):
 * 1. When child issues linked via specId 1 (Sub Issues) are closed:
 * 2. If the parent issue **is** a Wayfinder map：`Tags` 含 `wayfinder:map`，或
 *    `Tags` 含 `wayfinder` 且 `Wayfinder Role == "map"`（后者是 #152 把复合枚举拆成独立
 *    字段时的**迁移容忍**分支；字段不存在 ⇒ 按缺字段处理，绝不抛）;
 * 3. And the caller did not include the map itself in the close list (and closeMap !== true);
 * 4. And the parent map is currently in a Closed state (auto-closed by OneDev workflow);
 * 5. pi-onedev automatically reopens the parent map and reports it in the hint:
 *    "[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
 *
 * ## 为什么判据里没有标题正则（病史，别再放回去）
 * 旧实现用标题正则判「这是一张地图」，要求标题里有字面量 `wayfinder: map`。对现存 5 张
 * 真地图逐一实测**全部 MISS**（`pi-onedev#84` / `infra#1` / `ai-proxy-sentinel#148` /
 * `LivingMemory#1` / `plinth#1`），唯一命中过的是测试夹具自造的老式标题 —— 也就是说守护
 * 自上线起从未生效，而夹具从来没拿真标题试过（浅层夹具自嗨）。真信号一直在字段里：
 * 这 5 张票的 `Tags` 都含 `wayfinder:map`。
 *
 * 故标题**不参与运行时判定**（也不做 OR 旁路）：`test/guards/map-guard.guard.test.ts`
 * 里有一条反向守卫 —— 标题带 `wayfinder: map` 但 `Tags` 为空 ⇒ 必须判 `false`。
 *
 * ## 请求预算（每个父候选）
 * 父候选的字段值不在 `GET /issues/{id}` 的 wire 里（`withFields=true` 分支已按 #86 实测
 * 作废：`/issues` 载荷根本没有 fields 键）。故先做**零 HTTP** 的排除判定（close 列表 /
 * 关闭态），只有真到了「可能要被复活」这一步才补 1 次 `GET /issues/{id}/fields`。
 * 正常路径（父票仍 Open）请求数与改动前完全一致。
 */

import type { OneDevClient } from "./client.js";
import { parseIssueRef } from "./format.js";
import { fieldValueSet } from "./issues/fields.js";
import { getIssueFields } from "./issues/read.js";
import { resolveProject } from "./projects.js";
import type { Issue, IssueLink } from "./types.js";

/** Stock OneDev spec 1: Sub Issues (source=parent, target=child) */
export const SPEC_SUB_ISSUES = 1;

/** Wayfinder 的**地图**标记（`Tags` 的多值枚举之一；实例 bootstrap 见 #113）。 */
export const WAYFINDER_MAP_TAG = "wayfinder:map";

/** 裸 `wayfinder` 标签：配合 `Wayfinder Role` 表达角色（#152 的迁移形态）。 */
export const WAYFINDER_TAG = "wayfinder";

/** 角色字段（#152 新增；本文件的判定对它**容缺**，不存在时不抛）。 */
export const WAYFINDER_ROLE_FIELD = "Wayfinder Role";

/** 角色字段里代表「这是一张地图」的取值。 */
export const WAYFINDER_ROLE_MAP = "map";

/** 归一成小写 token 集合（标量 → 单元素；缺字段 / null → 空集）。 */
function tagTokens(value: unknown): string[] {
	return fieldValueSet(value).map((v) => v.trim().toLowerCase());
}

/**
 * Check whether a wire issue **is** a Wayfinder map — 只看字段，**不看标题**。
 *
 * 判据（两条之一）:
 *   ① `Tags` 含 `wayfinder:map`；
 *   ② `Tags` 含 `wayfinder` **且** `Wayfinder Role` 的值为 `map`（#152 迁移容忍）。
 *
 * `title` 只出现在入参形状里（调用方手里就是整张 wire），**不参与判定**——把它当判据
 * 就是 #153 修掉的那个病。`fields` 缺字段 / 为 null ⇒ 按「没有这个字段」处理，绝不抛。
 */
export function isWayfinderMap(issue: {
	title?: string | null;
	fields?: Record<string, unknown> | null;
}): boolean {
	const tags = tagTokens(issue.fields?.Tags);
	if (tags.includes(WAYFINDER_MAP_TAG)) return true;
	if (!tags.includes(WAYFINDER_TAG)) return false;
	return tagTokens(issue.fields?.[WAYFINDER_ROLE_FIELD]).includes(WAYFINDER_ROLE_MAP);
}

/** Check whether a state string matches any of the configured closed states (case-insensitive). */
export function isClosedState(
	state?: string | null,
	closedStates: readonly string[] = ["Closed"]
): boolean {
	if (!state) return false;
	const norm = state.trim().toLowerCase();
	return closedStates.some((s) => (s ?? "").trim().toLowerCase() === norm);
}

/**
 * Fetch issue links; gracefully degrades to [] on error (e.g. 404 or network).
 */
export async function fetchIssueLinks(cli: OneDevClient, issueId: number): Promise<IssueLink[]> {
	try {
		const links = await cli.get<IssueLink[]>(`/issues/${issueId}/links`);
		return Array.isArray(links) ? links : [];
	} catch {
		return [];
	}
}

/**
 * Fetch wire issue by internal id; null on error / 404.
 */
export async function fetchIssueById(cli: OneDevClient, issueId: number): Promise<Issue | null> {
	try {
		const wire = await cli.get<Issue>(`/issues/${issueId}`);
		return wire && typeof wire.id === "number" ? wire : null;
	} catch {
		return null;
	}
}

/**
 * Fetch one issue's field values (`GET /issues/{id}/fields`); null on error / 404.
 *
 * 这是 Map Guard 唯一可能新增的请求：`GET /issues/{id}` 的载荷**不含** fields
 * （`withFields` 分支已按 #86 实测作废），而判据必须读 `Tags`。降级为 null ⇒ 判不成地图
 * ⇒ 不复活（fail-closed 于「不误伤非地图父票」，而不是瞎复活）。
 */
export async function fetchIssueFieldValues(
	cli: OneDevClient,
	issueId: number
): Promise<Record<string, unknown> | null> {
	try {
		return await getIssueFields(cli, issueId);
	} catch {
		return null;
	}
}

/**
 * Resolve project path for a numeric project id (undefined when unresolvable).
 */
export async function pathOfProjectId(
	cli: OneDevClient,
	projectId: number
): Promise<string | undefined> {
	try {
		return (await resolveProject(cli, projectId)).path;
	} catch {
		return undefined;
	}
}

/**
 * Check whether the map was explicitly targeted in caller's requested close refs.
 */
export function isMapInCloseList(
	map: Issue,
	mapProjectPath: string | undefined,
	refs: readonly string[],
	targetIds: ReadonlySet<number>,
	defaultProject?: string
): boolean {
	if (targetIds.has(map.id)) return true;
	for (const rawRef of refs) {
		try {
			const parsed = parseIssueRef(rawRef);
			if (parsed.number === map.number) {
				const refProject = parsed.projectPath ?? defaultProject;
				if (!refProject || !mapProjectPath || refProject === mapProjectPath) {
					return true;
				}
			}
		} catch {
			// ignore unparseable refs
		}
	}
	return false;
}

export interface MapGuardOptions {
	/** When true, allows closing maps without auto-reopening. Default false. */
	closeMap?: boolean;
	/** Reopen target state. Default "Open". */
	reopenState?: string;
	/** Terminal states considered "Closed". Default ["Closed"]. */
	closedStates?: readonly string[];
	/** Fallback default project for parsing bare refs. */
	defaultProject?: string;
}

export interface MapGuardResult {
	revivedMaps: string[];
	hint?: string;
}

/**
 * Collect unique parent issue IDs from closed child issues linked via SPEC_SUB_ISSUES.
 */
export async function collectParentIds(
	cli: OneDevClient,
	closedIssues: readonly { id: number }[]
): Promise<Set<number>> {
	const parentIds = new Set<number>();
	for (const issue of closedIssues) {
		const links = await fetchIssueLinks(cli, issue.id);
		for (const link of links) {
			if (
				link?.specId === SPEC_SUB_ISSUES &&
				link?.targetId === issue.id &&
				link?.sourceId !== issue.id
			) {
				parentIds.add(link.sourceId);
			}
		}
	}
	return parentIds;
}

/**
 * Attempt to revive a single parent issue if it is a Closed Wayfinder map not in the close list.
 * Returns the formatted mapRef on successful revival, or null if skipped/failed.
 */
export async function tryReviveParentMap(
	cli: OneDevClient,
	parentId: number,
	refs: readonly string[],
	targetIds: ReadonlySet<number>,
	opts: MapGuardOptions
): Promise<string | null> {
	const parent = await fetchIssueById(cli, parentId);
	if (!parent) {
		return null;
	}

	const pid = parent.projectId ?? parent.project;
	const projectPath = typeof pid === "number" ? await pathOfProjectId(cli, pid) : undefined;

	if (isMapInCloseList(parent, projectPath, refs, targetIds, opts.defaultProject)) {
		return null;
	}

	const closedStates = opts.closedStates?.length ? opts.closedStates : ["Closed"];
	if (!isClosedState(parent.state, closedStates)) {
		return null;
	}

	// 只有走到这一步（父票**确实**处于关闭态且不在 close 列表）才花这 1 次 /fields：
	// 正常路径（父票仍 Open）请求数与改动前一致。
	const fields = await fetchIssueFieldValues(cli, parent.id);
	if (!isWayfinderMap({ title: parent.title, fields })) {
		return null;
	}

	const reopenTarget = opts.reopenState ?? "Open";
	try {
		await cli.post(`/issues/${parent.id}/state-transitions`, {
			state: reopenTarget,
			fields: {},
		});
		return projectPath ? `${projectPath}#${parent.number}` : `#${parent.number}`;
	} catch {
		return null;
	}
}

/**
 * Perform Map Guard inspection and revival after closing sub-issues.
 */
export async function guardWayfinderMaps(
	cli: OneDevClient,
	closedIssues: readonly { id: number; number?: number }[],
	refs: readonly string[],
	opts: MapGuardOptions = {}
): Promise<MapGuardResult> {
	if (opts.closeMap || closedIssues.length === 0) {
		return { revivedMaps: [] };
	}

	const parentIds = await collectParentIds(cli, closedIssues);
	if (parentIds.size === 0) {
		return { revivedMaps: [] };
	}

	const targetIds = new Set(closedIssues.map((i) => i.id));
	const revivedMaps: string[] = [];

	for (const parentId of parentIds) {
		const revived = await tryReviveParentMap(cli, parentId, refs, targetIds, opts);
		if (revived) {
			revivedMaps.push(revived);
		}
	}

	if (revivedMaps.length > 0) {
		const mapRefText = revivedMaps.join(", ");
		const hint = `[Map Guard] 检测到父级地图 ${mapRefText} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态`;
		return { revivedMaps, hint };
	}

	return { revivedMaps: [] };
}
