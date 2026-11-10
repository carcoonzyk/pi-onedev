/**
 * Codemode 沙箱批量编排引擎与高阶 SDK。
 * 为 Agent 在 JavaScript 沙箱中提供一键拆单、批量关单、提取全景子母任务树能力。
 */

import type { OneDevClient } from "./client.js";
import { briefIssue } from "./format.js";
import { resolveIssue } from "./issues.js";
import { createIssue } from "./issues/create.js";
import { getIssue, issueOpBrief } from "./issues/read.js";
import { closeIssue, stateCandidateNames } from "./issues/transition.js";
import { addLink, listLinks } from "./links.js";
import * as projectsOps from "./projects.js";
import { withCallSignal } from "./runtime/call-scope.js";
import { stateConfig } from "./tool-runtime.js";
import type { Issue } from "./types.js";

export interface DecomposeTask {
	title: string;
	description?: string;
}

export interface DecomposeResult {
	parentRef: string;
	subIssues: Array<{ ref: string; title: string }>;
}

export interface IssueTreeNode {
	ref: string;
	title: string;
	state: string;
	subIssuesCount: number;
	subIssues: Array<{ ref: string; number: number; state: string; title: string }>;
}

/**
 * 一键为父工单批量派生并挂载子工单（Spec 1: Sub Issues）。
 */
export async function decompose(
	cli: OneDevClient,
	parentRef: string,
	subTasks: DecomposeTask[],
	defaultProject?: string,
	signal?: AbortSignal
): Promise<DecomposeResult> {
	// pi-onedev#175：Codemode 高阶导出也接取消——内部每一次调用都拿到同一个 signal。
	const scoped = withCallSignal(cli, signal);
	await resolveIssue(scoped, parentRef, defaultProject);
	const parentWire = await getIssue(scoped, parentRef, defaultProject);
	if (parentWire.projectId === undefined) {
		throw new Error(`Issue ${parentRef} missing projectId`);
	}
	const proj = await projectsOps.resolveProject(scoped, parentWire.projectId);
	const op = await issueOpBrief(scoped, parentWire, { projectPath: proj.path });

	const generated: Array<{ ref: string; title: string }> = [];
	for (const task of subTasks) {
		const created = await createIssue(scoped, {
			projectId: proj.id,
			title: task.title,
			description: task.description,
		});
		const subRef = `${proj.path}#${created.number}`;
		await addLink(scoped, {
			source: op.ref,
			target: subRef,
			specId: 1,
			defaultProject: proj.path,
		});
		generated.push({ ref: subRef, title: task.title });
	}

	return {
		parentRef: op.ref,
		subIssues: generated,
	};
}

/**
 * 递归/全景提取子母工单层级树。
 */
export async function getTree(
	cli: OneDevClient,
	parentRef: string,
	defaultProject?: string,
	signal?: AbortSignal
): Promise<IssueTreeNode> {
	const scoped = withCallSignal(cli, signal);
	const full = await getIssue(scoped, parentRef, defaultProject);
	const op = await issueOpBrief(scoped, full, { projectPath: defaultProject });
	const links = await listLinks(scoped, { ref: parentRef, defaultProject });

	const childLinks = links.filter((l) => l.specId === 1 && l.sourceId === full.id);
	const children: Array<{ ref: string; number: number; state: string; title: string }> = [];

	for (const l of childLinks) {
		try {
			const childWire = await scoped.get<Issue>(`/issues/${l.targetId}`);
			const b = briefIssue(childWire);
			children.push({
				ref: b.urlHint,
				number: b.number,
				state: b.state,
				title: b.title,
			});
		} catch {
			// 跳过无法获取的脏链接
		}
	}

	return {
		ref: op.ref,
		title: full.title,
		state: full.state,
		subIssuesCount: children.length,
		subIssues: children,
	};
}

/**
 * 批量关单并带 Map Guard 守护。
 */
export function closeBatch(
	cli: OneDevClient,
	refs: string[],
	options: { comment?: string; defaultProject?: string; closeMap?: boolean } = {},
	signal?: AbortSignal
) {
	const cfg = stateConfig();
	const candidates = stateCandidateNames([...cfg.closedStates, cfg.reopenState]);
	return closeIssue(withCallSignal(cli, signal), refs, {
		comment: options.comment,
		defaultProject: options.defaultProject,
		closedStates: cfg.closedStates,
		stateCandidates: candidates,
		closeMap: options.closeMap,
		reopenState: cfg.reopenState,
	});
}
