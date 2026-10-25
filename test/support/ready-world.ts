/**
 * #96 的**同一个**夹具世界 + 本地扫描判据（行为测试与守卫测试共用）。
 *
 * 判据纪律：本地扫描（`/links`、`/fields` 逐票真相）与下推 query **各算一遍**，
 * 只在"两边逐 id 相等"上断言。若谁把 query 的某条子句改坏，两侧必然不等 ——
 * 这才是能抓住语义破坏的判据，而不是"断言 query 里含某个词"。
 */
import type { EvalIssue, EvalLink } from "./issue-query-eval.js";

export const PROJECT = "demo";

/** Map #84 的世界：正常子单 / 被指派子单 / 孤儿 / 父工单 / 已关闭子单 / 阻塞边。 */
export function makeWorld(): { issues: EvalIssue[]; links: EvalLink[] } {
	const issues: EvalIssue[] = [
		{ id: 1, number: 84, title: "[wayfinder:map] demo map", state: "Open", projectPath: PROJECT }, // 地图根
		{ id: 10, number: 85, title: "child A", state: "Open", projectPath: PROJECT },
		{ id: 11, number: 86, title: "child B", state: "Open", projectPath: PROJECT },
		{
			id: 12,
			number: 87,
			title: "child C (assigned bob)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["bob"],
		},
		{
			id: 14,
			number: 89,
			title: "child D (assigned carol)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["carol"],
		},
		{
			id: 13,
			number: 88,
			title: "orphan (assigned carol)",
			state: "Open",
			projectPath: PROJECT,
			assignees: ["carol"],
		},
		{ id: 20, number: 99, title: "orphan (no parent)", state: "Open", projectPath: PROJECT },
		{ id: 30, number: 100, title: "parent of two", state: "Open", projectPath: PROJECT },
		{ id: 31, number: 101, title: "child of 30 (a)", state: "Open", projectPath: PROJECT },
		{ id: 32, number: 102, title: "child of 30 (b)", state: "Open", projectPath: PROJECT },
		{ id: 40, number: 103, title: "closed child", state: "Closed", projectPath: PROJECT },
		{ id: 25, number: 90, title: "open blocker", state: "Open", projectPath: PROJECT },
		{ id: 26, number: 91, title: "blocked by 11", state: "Open", projectPath: PROJECT },
		{ id: 2, number: 200, title: "other project issue", state: "Open", projectPath: "other" },
	];
	let nextId = 500;
	const link = (sourceId: number, targetId: number, specId: number): EvalLink => {
		nextId += 1;
		return { id: nextId, sourceId, targetId, specId };
	};
	const links: EvalLink[] = [
		link(1, 10, 1), // map → child A
		link(1, 11, 1), // map → child B
		link(1, 12, 1), // map → child C
		link(1, 14, 1), // map → child D
		link(1, 40, 1), // map → closed child
		link(30, 31, 1), // parent → 31
		link(30, 32, 1), // parent → 32
		link(1, 20, 3), // Blocks: map blocks orphan (direction is NOT queryable, #87)
		link(25, 10, 3), // Blocks: 25 blocks child A (incoming ⇒ A is blocked)
		link(11, 26, 3), // Blocks: child B blocks 26 (SOURCE side ⇒ B is NOT blocked, #2)
	];
	return { issues, links };
}

export function sortedIds(rows: readonly { id: number }[] | readonly number[]): number[] {
	const raw = rows.map((r) => (typeof r === "number" ? r : r.id));
	return [...raw].sort((a, b) => a - b);
}

/** Children of a map (spec-1 target side). */
export function childIdsLocal(links: readonly EvalLink[], mapId: number): number[] {
	return links
		.filter((l) => l.specId === 1 && l.sourceId === mapId && l.targetId !== mapId)
		.map((l) => l.targetId);
}

/** Symmetric difference, so a mismatch always names the offending ids. */
export function setDiff(
	a: readonly number[],
	b: readonly number[]
): { onlyA: number[]; onlyB: number[] } {
	const sa = new Set(a);
	const sb = new Set(b);
	return {
		onlyA: [...sa].filter((x) => !sb.has(x)).sort((x, y) => x - y),
		onlyB: [...sb].filter((x) => !sa.has(x)).sort((x, y) => x - y),
	};
}
