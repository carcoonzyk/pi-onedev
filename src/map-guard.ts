/**
 * Map Guard: protects Wayfinder map issues from being inadvertently closed
 * by OneDev server-side workflow rules when all Sub Issues are closed.
 *
 * Spec (pi-onedev#153 — 判据锚在**字段**，不看标题；2026-10-26 设计变更后主判据是 `Type`):
 * 1. When child issues linked via specId 1 (Sub Issues) are closed:
 * 2. If the parent issue **is** a Wayfinder map：`Type` 含 `map`（新形态，实例已把 `Type`
 *    改成多值 ChoiceField），或 `Tags` 含 `wayfinder:map`（旧形态；存量 ~80 张地图尚未迁移，
 *    迁移属 #152，故**两种形态必须都判对**）;
 * 3. And the caller did not include the map itself in the close list (and closeMap !== true);
 * 4. And the parent map is currently in a Closed state (auto-closed by OneDev workflow);
 * 5. pi-onedev automatically reopens the parent map and reports it in the hint:
 *    "[Map Guard] 检测到父级地图 ${mapRef} 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
 *
 * ## 角色语义自 2026-10-26 起只在 `Type` 里（旧角色字段已删，别再为它写分支）
 * 早期设计另有一个单值「角色」字段来表达 map / research / task 等角色。该字段已从实例
 * **删除**，角色改由多值 `Type` 承载（`["wayfinder","map"]` / `["wayfinder","research"]`
 * / `["Bug","wayfinder","research"]`，实例实测可写可回读）。故本文件不再持有任何针对
 * 该字段的常量或分支：对着一个已不存在的字段判 true/false 既不会生效，又会把「读到旧值」
 * 伪装成「判对了」。`test/guards/map-guard.guard.test.ts` 轴 4 留了一条负控：即使 wire 里
 * 仍带着那个旧字段，也**不得**因此抬升为地图。
 *
 * ## 为什么判据里没有标题正则（病史，别再放回去）
 * 旧实现用标题正则判「这是一张地图」，要求标题里有字面量 `wayfinder: map`。对现存 5 张
 * 真地图逐一实测**全部 MISS**（`pi-onedev#84` / `infra#1` / `ai-proxy-sentinel#148` /
 * `LivingMemory#1` / `plinth#1`），唯一命中过的是测试夹具自造的老式标题 —— 也就是说守护
 * 自上线起从未生效，而夹具从来没拿真标题试过（浅层夹具自嗨）。真信号一直在字段里。
 *
 * 故标题**不参与运行时判定**（也不做 OR 旁路）：`test/guards/map-guard.guard.test.ts`
 * 里有一条反向守卫 —— 标题带 `wayfinder: map` 但两个字段都为空 ⇒ 必须判 `false`。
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

/** `Type` 字段的 display name（实例已改为多值 ChoiceField）。 */
export const TYPE_FIELD = "Type";

/** `Tags` 字段的 display name（旧形态地图标记就住在这里）。 */
export const TAG_FIELD = "Tags";

/**
 * 新形态的**地图**标记：多值 `Type` 的成员 `map`（实例实测：`"Type" is "map"` 对多值
 * ChoiceField 是**成员判定**，`not (…)` 给补集）。
 */
export const WAYFINDER_MAP_TYPE = "map";

/**
 * 旧形态的**地图**标记：`Tags` 的多值枚举之一（实例 bootstrap 见 #113）。
 * 保留它纯粹是迁移容忍——存量地图目前只有旧标签，迁移属 #152。
 */
export const WAYFINDER_MAP_TAG = "wayfinder:map";

/** 归一成小写 token 集合（标量 → 单元素；缺字段 / null → 空集）。 */
function fieldTokens(value: unknown): string[] {
	return fieldValueSet(value).map((v) => v.trim().toLowerCase());
}

/**
 * Check whether a wire issue **is** a Wayfinder map — 只看字段，**不看标题**。
 *
 * 判据（两条之一，新旧双形态）:
 *   ① `Type` 含 `map`（新形态；主判据）；
 *   ② `Tags` 含 `wayfinder:map`（旧形态；迁移期兜底，#152 才会批量改 `Type`）。
 *
 * 两条都必须留：存量地图还没迁移，只留 ① 会把它们全部误判成非地图（Map Guard 静默失效）；
 * 只留 ② 则新建的地图（写 `Type`）同样判不出。
 *
 * `title` 只出现在入参形状里（调用方手里就是整张 wire），**不参与判定**——把它当判据
 * 就是 #153 修掉的那个病。`fields` 缺字段 / 为 null ⇒ 按「没有这个字段」处理，绝不抛。
 */
export function isWayfinderMap(issue: {
	title?: string | null;
	fields?: Record<string, unknown> | null;
}): boolean {
	if (fieldTokens(issue.fields?.[TYPE_FIELD]).includes(WAYFINDER_MAP_TYPE)) return true;
	return fieldTokens(issue.fields?.[TAG_FIELD]).includes(WAYFINDER_MAP_TAG);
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
 * （`withFields` 分支已按 #86 实测作废），而判据必须读 `Type` / `Tags`。降级为 null ⇒
 * 判不成地图 ⇒ 不复活（fail-closed 于「不误伤非地图父票」，而不是瞎复活）。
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
