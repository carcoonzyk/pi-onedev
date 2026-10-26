/**
 * onedev_assignees ops: get / set / clear / claim.
 *
 * OneDev models assignees as the issue field "Assignees" (string usernames):
 * - GET  /issues/{id}/fields  -> {"Assignees": ["user"] | null, ...}
 * - POST /issues/{id}/fields  {"Assignees": "user" | ["u1","u2"] | null}
 *
 * Claim semantics (SPEC 关键语义):
 *   1. GET fields — if already assigned:
 *        · by the claimer themself -> idempotent success
 *        · by someone else         -> explicit conflict (holder + since)
 *   2. POST fields {"Assignees": [me]}
 *   3. re-GET fields to verify the assignment stuck on us; a mismatch means
 *      another actor won the race between check and set -> conflict report.
 * The conflict's holder/since are recovered from /issues/{id}/changes.
 */

import type { OneDevClient } from "./client.js";
import { batchItemError } from "./errors.js";
import { resolveIssue, transitionIssue } from "./issues.js";

export async function getAssignees(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<string[]> {
	const wire = await resolveIssue(cli, ref, defaultProject);
	const fields = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
	return normalizeAssignees(fields.Assignees);
}

export function normalizeAssignees(value: unknown): string[] {
	if (typeof value === "string") return value.length > 0 ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
	return [];
}

async function setAssigneesValue(
	cli: OneDevClient,
	internalId: number,
	value: string[] | null
): Promise<void> {
	await cli.post(`/issues/${internalId}/fields`, { Assignees: value });
}

export interface SetAssigneesResult {
	issue: number;
	assignees: string[];
}

/** Set (replace) the assignee list of an issue. */
export async function setAssignees(
	cli: OneDevClient,
	params: { ref: string; users: string[]; defaultProject?: string }
): Promise<SetAssigneesResult> {
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	const value = params.users.length > 0 ? params.users : null;
	await setAssigneesValue(cli, wire.id, value);
	const current = await getAssignees(cli, params.ref, params.defaultProject);
	return { issue: wire.number, assignees: current };
}

/** Remove all assignees from an issue. */
export async function clearAssignees(
	cli: OneDevClient,
	params: { ref: string; defaultProject?: string }
): Promise<SetAssigneesResult> {
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);
	await setAssigneesValue(cli, wire.id, null);
	const current = await getAssignees(cli, params.ref, params.defaultProject);
	return { issue: wire.number, assignees: current };
}

// ---------------------------------------------------------------------------
// Claim (anti-race)
// ---------------------------------------------------------------------------

export interface ConflictInfo {
	/** Username currently holding the assignment. */
	holder: string;
	/** Best-effort timestamp of when the holder took it (null if unknown). */
	since: string | null;
}

export interface ClaimResult {
	claimed: boolean;
	issue: number;
	user: string;
	reason: "assigned" | "already-yours" | "conflict";
	conflict?: ConflictInfo;
	fieldsAfter: Record<string, unknown> | null;
	/** #156: `start:true` 时流转后的**回读**状态（认领成功且流转也成功时才有）。 */
	state?: string;
	/** #156: `start:true` 且目标态已是当前态（零 POST 的幂等命中）。 */
	noop?: boolean;
	/**
	 * #156: 认领**成功**但状态流转失败（或回读发现被自动流转抢了方向盘）。
	 * 刻意不把整个 claim 判失败：票已经归你了，假装没认领就是撒谎。
	 */
	stateWarning?: string;
}

interface ChangeCandidate {
	date: string | null;
	userName: string | null;
}

/**
 * Best-effort scan of the issue change history for the most recent change
 * touching the "Assignees" field. Wire shape varies across versions; parse
 * defensively and give up silently (since=null) rather than fail the claim.
 */
function findLastAssigneesChange(raw: unknown): ChangeCandidate | null {
	if (!Array.isArray(raw)) return null;
	let best: ChangeCandidate | null = null;
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		const serialized = safeStringify(e);
		if (!serialized.includes("Assignees")) continue;
		const date = typeof e.date === "string" ? e.date : null;
		const user =
			extractUserName(e.user) ??
			extractUserName(e.userName) ??
			(typeof e.userId === "number" ? `userId:${e.userId}` : null);
		if (date && (!best || (best.date ?? "") < date)) best = { date, userName: user };
		else if (!best && user) best = { date: null, userName: user };
	}
	return best;
}

function extractUserName(v: unknown): string | null {
	if (typeof v === "string") return v;
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if (typeof o.name === "string") return o.name;
	}
	return null;
}

function safeStringify(v: unknown): string {
	try {
		return JSON.stringify(v) ?? "";
	} catch {
		return "";
	}
}

/**
 * #156：`claim({start:true})` 的第二段——"认领成功 ⇒ 切到 config 的 `states.inProgress`"。
 *
 * **失败分离是硬约束**：认领已经成功（票在你手上），流转失败不得把整个 claim 判失败，
 * 否则调用方会去重试认领（徒劳）或以为没认领（去抢别人的票）。故只挂 `stateWarning`
 * （与 `create` 的 `fieldsWarning` 同构），`claimed` 保持 true。
 *
 * 幂等/回读告警全在 `transitionIssue` 里（单一实现）：目标态已是当前态 ⇒ 零 POST + noop。
 */
async function applyStartState(
	cli: OneDevClient,
	args: { ref: string; defaultProject?: string; startState?: string },
	result: ClaimResult
): Promise<ClaimResult> {
	if (args.startState === undefined) return result;
	try {
		const t = await transitionIssue(cli, args.ref, args.startState, undefined, args.defaultProject);
		return {
			...result,
			state: t.state,
			...(t.noop ? { noop: true } : {}),
			...(t.stateWarning ? { stateWarning: t.stateWarning } : {}),
		};
	} catch (err) {
		return {
			...result,
			stateWarning: `认领成功，但状态流转到「${args.startState}」失败：${batchItemError(err)}`,
		};
	}
}

/**
 * Try to claim an issue by assigning it to `user ?? current account`.
 * Never throws on contention — reports the conflict instead.
 */
export async function claimIssue(
	cli: OneDevClient,
	params: {
		ref: string;
		user?: string;
		defaultProject?: string;
		/** #156: `claim({start:true})` 的目标态（已在工具层由 config `states.inProgress` 解析）。 */
		startState?: string;
	}
): Promise<ClaimResult> {
	const me = await cli.me();
	const target = params.user ?? me.name;
	const wire = await resolveIssue(cli, params.ref, params.defaultProject);

	const before = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
	const current = normalizeAssignees(before.Assignees);

	if (current.includes(target)) {
		return applyStartState(cli, params, {
			claimed: true,
			issue: wire.number,
			user: target,
			reason: "already-yours",
			fieldsAfter: before,
		});
	}
	if (current.length > 0) {
		const changes = await cli.get<unknown>(`/issues/${wire.id}/changes`);
		const lastChange = findLastAssigneesChange(changes);
		return {
			claimed: false,
			issue: wire.number,
			user: target,
			reason: "conflict",
			conflict: { holder: current.join(", "), since: lastChange?.date ?? null },
			fieldsAfter: before,
		};
	}

	// Unassigned -> attempt the take.
	// R2 #12 TOCTOU guard: OneDev's REST has NO conditional update for the
	// Assignees field (IssueResource.setFields carries no If-Match/version
	// precondition), so we shrink the check->set race window by re-reading a
	// fresh snapshot immediately before writing. A non-empty snapshot means
	// someone claimed between our first check and now -> refuse to overwrite.
	// Residual race AFTER this snapshot is still caught by the post-set
	// verify readback below.
	const preSet = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
	const preSetAssignees = normalizeAssignees(preSet.Assignees);
	if (preSetAssignees.length > 0) {
		const changes = await cli.get<unknown>(`/issues/${wire.id}/changes`);
		const lastChange = findLastAssigneesChange(changes);
		return {
			claimed: false,
			issue: wire.number,
			user: target,
			reason: "conflict",
			conflict: { holder: preSetAssignees.join(", "), since: lastChange?.date ?? null },
			fieldsAfter: preSet,
		};
	}

	await setAssigneesValue(cli, wire.id, [target]);

	// Re-read to verify we actually won (someone may have raced us).
	const after = await cli.get<Record<string, unknown>>(`/issues/${wire.id}/fields`);
	const now = normalizeAssignees(after.Assignees);
	if (now.length === 1 && now[0] === target) {
		return applyStartState(cli, params, {
			claimed: true,
			issue: wire.number,
			user: target,
			reason: "assigned",
			fieldsAfter: after,
		});
	}

	const changes = await cli.get<unknown>(`/issues/${wire.id}/changes`);
	const lastChange = findLastAssigneesChange(changes);
	return {
		claimed: false,
		issue: wire.number,
		user: target,
		reason: "conflict",
		conflict: {
			holder: now.length > 0 ? now.join(", ") : "<cleared concurrently>",
			since: lastChange?.date ?? null,
		},
		fieldsAfter: after,
	};
}
