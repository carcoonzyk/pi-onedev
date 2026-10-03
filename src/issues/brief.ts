/**
 * Issue **读·整形** 面：列表结果 → IssueBrief 列表（pi-onedev#45 从 `src/issues.ts` 拆出）。
 *
 * 查询/分页在 ./query.ts；引用解析在 ./ref.ts。本模块只负责"把 wire issue 变成给 LLM 读的简报"。
 */

import type { OneDevClient } from "../client.js";
import { briefIssue } from "../format.js";
import { listProjects } from "../projects.js";
import type { Issue } from "../types.js";

/** Result of {@link briefGlobalIssues}: briefs plus an optional degradation hint. */
export interface GlobalBriefResult {
	briefs: ReturnType<typeof briefIssue>[];
	/** Present only when the projectId→path mapping could not be built and urlHints degraded to "#N". */
	hint?: string;
}

/**
 * R2 #15 — shape list results into IssueBriefs.
 *
 * With a project scope, briefIssue already emits complete "path#N" urlHints.
 * On the GLOBAL (no-project) path the wire issues carry `projectId`, so we
 * build a projectId→path map with ONE projects.list call and complete every
 * "#N" to "path#N" (the ambiguous bare-"#N" shape was the root of the #4
 * mis-close incident). If the mapping call fails we degrade to the old
 * behavior but SAY SO via `hint` instead of failing the whole list.
 */
export async function briefGlobalIssues(
	cli: OneDevClient,
	wires: Issue[],
	project?: string | null
): Promise<GlobalBriefResult> {
	const briefs = wires.map((w) => briefIssue(w, { project: project ?? null }));
	if (project) return { briefs };
	const ids = [
		...new Set(
			wires.map((w) => w.projectId ?? w.project).filter((v): v is number => typeof v === "number")
		),
	];
	if (ids.length === 0) return { briefs };
	try {
		const projects = await listProjects(cli, { limit: 500 });
		const pathById = new Map(projects.map((p) => [p.id, p.path]));
		return {
			briefs: wires.map((w, i) => {
				const pid = w.projectId ?? w.project;
				const path = typeof pid === "number" ? pathById.get(pid) : undefined;
				return path ? briefIssue(w, { project: path }) : briefs[i];
			}),
		};
	} catch {
		return {
			briefs,
			hint: '项目路径解析失败，urlHint 退化为 "#N" 形式；引用工单时请补全为完整的 "projectPath#N"',
		};
	}
}
