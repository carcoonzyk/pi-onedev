/**
 * apply 的写原语（pi-onedev#195 / 194b）。
 *
 * 每个原语只做**一件事**，并且都复用已有业务模块（不写第二套 HTTP 形态）：
 *   - 评论 POST：`POST /issue-comments`（`userId` 可指定原作者，需管理员 token）；
 *   - 正文：`updateIssueDescription`（`POST /issues/{id}/description`，已带 text-hygiene）；
 *   - 状态：`transitionIssue`（noop 判定在客户端，服务端对冗余流转回 200 空体）；
 *   - 链接：`addLink`（specId 直传，方向由调用方按源边换算）。
 */
import type { OneDevClient } from "../client.js";
import { OneDevError } from "../client.js";
import { pathOfProjectId } from "../issues/ref.js";
import { transitionIssue } from "../issues/transition.js";
import { updateIssueDescription } from "../issues/update.js";
import { setIssueIterations } from "../iterations.js";
import { addLink } from "../links.js";
import type { Issue, IssueLink } from "../types.js";
import { setOwnEstimatedTime } from "../worklog.js";
import { migratedCommentIds } from "./comment-body.js";
import { readAllComments } from "./plan-read.js";

/** 目标单上已迁移过的源评论 id（续跑跳过判据；按 marker 判定，不靠内容比对）。 */
export async function readMigratedCommentIds(
	cli: OneDevClient,
	ref: string,
	defaultProject?: string
): Promise<Set<number>> {
	const rows = await readAllComments(cli, ref, defaultProject);
	return migratedCommentIds(rows.map((row) => row.content ?? ""));
}

/** `POST /issue-comments`；返回新评论 id（`userId` 是原作者 ⇒ 需管理员 token）。 */
export async function postComment(
	cli: OneDevClient,
	p: { issueId: number; userId: number; content: string }
): Promise<number> {
	const created = await cli.post("/issue-comments", {
		issueId: p.issueId,
		userId: p.userId,
		content: p.content,
	});
	const id = Number(created);
	if (!Number.isSafeInteger(id) || id <= 0)
		throw new OneDevError(
			`评论端点未返回评论 id（实际 ${JSON.stringify(created)}）`,
			undefined,
			false,
			{
				code: "UPSTREAM",
				hint: "服务端契约变化：POST /issue-comments 应回新评论的内部 id",
			}
		);
	return id;
}

/** 写正文（text-hygiene 在 updateIssueDescription 内；返回 hygiene 提示）。 */
export async function writeDescription(
	cli: OneDevClient,
	issueId: number,
	description: string
): Promise<string[]> {
	return updateIssueDescription(cli, issueId, description);
}

export interface StateOutcome {
	status: "applied" | "noop" | "skipped";
	detail: string | null;
}

/**
 * 状态保真：**一次** state-transitions。
 * 目标状态规格不可读 ⇒ 不猜；目标没有同名状态 ⇒ 跳过并报告（绝不自动创建状态）。
 */
export async function migrateState(
	cli: OneDevClient,
	p: { ref: string; state: string; targetStates: readonly string[] | null; defaultProject?: string }
): Promise<StateOutcome> {
	if (p.targetStates === null)
		return {
			status: "skipped",
			detail: "目标状态规格不可读（/settings/issue 需要管理员）⇒ 不猜状态名",
		};
	if (!p.targetStates.includes(p.state))
		return { status: "skipped", detail: `目标项目没有同名状态「${p.state}」` };
	const result = await transitionIssue(
		cli,
		p.ref,
		p.state,
		undefined,
		p.defaultProject,
		p.targetStates
	);
	return result.noop
		? { status: "noop", detail: "目标单已是该状态（客户端 noop，未发请求）" }
		: { status: "applied", detail: null };
}

/** 解析链接对端的可移植引用（跨项目原生链接：`{peerProject}#{number}`）。 */
export async function resolvePeerRef(
	cli: OneDevClient,
	peerId: number
): Promise<{ id: number; ref: string }> {
	const wire = await cli.get<Issue>(`/issues/${String(peerId)}`);
	const pid = wire.projectId ?? wire.project;
	const path = pid === undefined ? undefined : await pathOfProjectId(cli, Number(pid));
	if (path === undefined || typeof wire.number !== "number")
		throw new OneDevError(`无法解析对端工单 #${String(peerId)} 的项目路径`, undefined, true, {
			code: "UPSTREAM",
			hint: "链接迁移需要把 id 归一成 `project#number`；路径解析失败时宁可报错也不写裸 id",
		});
	return { id: peerId, ref: `${path}#${String(wire.number)}` };
}

/** 建边（`source`/`target` 已按源边方向换算；specId 原样沿用）。 */
export async function addNativeLink(
	cli: OneDevClient,
	p: { source: string; target: string; specId: number }
): Promise<number> {
	const created = await addLink(cli, { source: p.source, target: p.target, specId: p.specId });
	return created.id;
}

/** 目标单的现有链接（幂等去重的读面；读不到就由调用方降级成“无法去重”告警）。 */
export async function readIssueLinks(cli: OneDevClient, issueId: number): Promise<IssueLink[]> {
	const rows = await cli.get<IssueLink[]>(`/issues/${String(issueId)}/links`);
	return Array.isArray(rows) ? rows : [];
}

/** 边的等价键（同 `sourceId:targetId:specId` = 同一条边，服务端不会自动去重）。 */
export function linkKey(sourceId: number, targetId: number, specId: number): string {
	return `${String(sourceId)}:${String(targetId)}:${String(specId)}`;
}

/** 目标单上已有边的等价键集合（评审 P2-1：重跑不得重复建边）。 */
export function existingLinkKeys(links: readonly IssueLink[]): Set<string> {
	return new Set(links.map((l) => linkKey(l.sourceId, l.targetId, l.specId)));
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * 迭代排期（评审 P1-1）：复用 `setIssueIterations`（`POST /issues/{id}/iterations`，体是 id 数组本体）。
 *
 * **不致命**：工单已建成，排期失败只能降级成报告（调用方把 error 写进 warnings）。
 * 失败时 `applied` 为空数组 —— 服务端是整体拒绝（406），不会半排期，不假装部分成功。
 */
export async function applyIterations(
	cli: OneDevClient,
	p: { ref: string; iterationIds: readonly number[] }
): Promise<{ applied: number[]; error: string | null }> {
	if (p.iterationIds.length === 0) return { applied: [], error: null };
	try {
		const out = await setIssueIterations(cli, {
			ref: p.ref,
			iterationIds: [...p.iterationIds],
		});
		return { applied: out.iterationIds, error: null };
	} catch (err) {
		return { applied: [], error: errorText(err) };
	}
}

/**
 * 预估工时（评审 P1-1）：复用 `setOwnEstimatedTime`（`POST /issues/{id}/own-estimated-time`，裸整数体）。
 * 非致命：失败只回 error，由调用方记 warnings。
 */
export async function applyEstimatedTime(
	cli: OneDevClient,
	p: { ref: string; minutes: number }
): Promise<{ applied: boolean; error: string | null }> {
	try {
		await setOwnEstimatedTime(cli, { ref: p.ref, minutes: p.minutes });
		return { applied: true, error: null };
	} catch (err) {
		return { applied: false, error: errorText(err) };
	}
}
