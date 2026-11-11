/**
 * onedev_links ops: add / addBatch / remove（**写面**；读面见 `./link-views.ts`）。
 *
 * POST   /issue-links   {sourceId,targetId,specId} -> new link id
 * GET/DELETE /issue-links/{id}
 *
 * ---------------------------------------------------------------------------
 * 语义化写法（pi-onedev#91）
 * ---------------------------------------------------------------------------
 * 调用方不再面对裸 specId：`relation: "blocked_by" | "blocking"` 由本模块换算成
 * blocker/blocked 角色。约定恒为 **source = blocker，target = blocked**（#33）。
 *
 *   relation:"blocking"  ⇒ subject 阻塞 peer ⇒ POST {sourceId: subject, targetId: peer}
 *   relation:"blocked_by" ⇒ subject 被 peer 阻塞 ⇒ POST {sourceId: peer, targetId: subject}
 *
 * 换算的判据是**服务端收到的 body**，不是函数签名。显式 `specId` 的旧形态完整保留
 * （向后兼容），两种写法同时给出且指向不同 spec ⇒ 任何 HTTP 之前就拒绝。
 *
 * `Blocks`(spec 3) 在 `#97` 之后有了 opposite 名 `Blocked By`，但两侧共用同一个
 * specId ⇒ **方向不在 specId 上**，由 `sourceId === thisIssueId` 本地推导（见
 * `./link-views.ts` 模块头）。本票不发明第二个 specId。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { batchItemError, customSpecHintText, translateInPlace } from "./errors.js";
import { parseIssueRef } from "./format.js";
import { type ResolvedIssue, resolveIssue } from "./issues.js";
import {
	type LinkRelation,
	RELATION_DIRECTION,
	SPEC_BLOCKS,
	directionOf,
	peerIdOf,
	rolesOf,
} from "./link-views.js";

export {
	type LinkBrief,
	type LinkDirection,
	type LinkRelation,
	type LinkView,
	SPEC_BLOCKS,
	listLinks,
} from "./link-views.js";

/** 成对解析 source/target（add 与 remove 共用同一套作用域规则）。 */
async function resolvePair(
	cli: OneDevClient,
	source: string,
	target: string,
	defaultProject?: string
): Promise<{ src: ResolvedIssue; tgt: ResolvedIssue }> {
	const srcRef = parseIssueRef(source);
	const tgtRef = parseIssueRef(target);
	const src = await resolveIssue(cli, source, defaultProject);

	// Target scope: explicit project in the target ref wins, then the source's
	// project scope, then the caller's default project.
	const tgtScope = tgtRef.projectPath ?? srcRef.projectPath ?? defaultProject;
	const tgt = await resolveIssue(
		cli,
		tgtRef.projectPath ? target : `${tgtScope}#${tgtRef.number}`,
		tgtScope ?? defaultProject
	);
	return { src, tgt };
}

export interface AddLinkInput {
	source: string;
	target: string;
	/** 显式 spec 的旧形态（向后兼容）；给了 `relation` 时不得与之矛盾。 */
	specId?: number;
	/** 语义化写法：subject=`source`，peer=`target`，内部换算 blocker/blocked。 */
	relation?: LinkRelation;
	defaultProject?: string;
}

export interface AddLinkResult {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
	/** 仅在语义化写法下回显，表明 source/target 是如何换算到 wire 角色的。 */
	relation?: LinkRelation;
}

export async function addLink(cli: OneDevClient, params: AddLinkInput): Promise<AddLinkResult> {
	// 参数冲突在任何 HTTP 之前拒绝：两种写法同时给出且指向不同 spec ⇒ 无可判定语义。
	if (params.relation !== undefined && params.specId !== undefined && params.specId !== SPEC_BLOCKS)
		throw new OneDevError(
			`relation:"${params.relation}" 与 specId:${params.specId} 冲突：blocked_by/blocking 恒指 Blocks(specId ${SPEC_BLOCKS})，两者同时给且不一致时无法判定该写哪类关系`,
			undefined,
			true,
			{ code: "VALIDATION", hint: "二选一：语义化写 relation，或旧形态写 specId" }
		);

	try {
		const specId = params.relation ? SPEC_BLOCKS : (params.specId ?? 1); // stock: 1 = Sub Issues
		const { src, tgt } = await resolvePair(
			cli,
			params.source,
			params.target,
			params.defaultProject
		);

		// 自环守卫（#91 验收轴 3）：比对**解析后的 id**，因此在任何 POST 之前拒绝，
		// 服务端不会因此多出任何一条边（守卫回读全边数量做精确计数）。
		if (src.id === tgt.id) throw new Error("cannot link an issue to itself");

		const wire = params.relation
			? rolesOf(params.relation, src.id, tgt.id)
			: { blockerId: src.id, blockedId: tgt.id };

		const created = await cli.post("/issue-links", {
			sourceId: wire.blockerId,
			targetId: wire.blockedId,
			specId,
		});
		return {
			id: Number(created),
			sourceId: wire.blockerId,
			targetId: wire.blockedId,
			specId,
			...(params.relation ? { relation: params.relation } : {}),
		};
	} catch (err) {
		// Issue #16: specId > 2 is NOT a stock spec (stock = 1 Sub Issues, 2 Related,
		// per DefaultDataService.java); failures on custom specs must point at the
		// instance's own docs instead of implying stock semantics.
		//
		// 🔴 pi-onedev#181 轮 3（review r2 / P1-1）：这里曾经先 `const msg = translateError(err)`
		// 再 `new OneDevError(msg…)` —— 文案与状态搬了，`code`/`cause` 一起蒸发，于是这条
		// **写**路径上按 Esc 与真实未知错误在信封上不可区分（字面量 census 也抓不到中转形态）。
		// 🔴 轮 5：原地翻译（同一引用），specId 提示是**文案装饰**，不参与分类。
		const specId = params.relation ? SPEC_BLOCKS : (params.specId ?? 1);
		throw translateInPlace(
			err,
			specId > 2 ? { message: (msg) => `${msg}（${customSpecHintText(specId)}）` } : {}
		);
	}
}

export interface BatchLinkInput {
	source: string;
	target: string;
	specId?: number;
}
export interface BatchLinkResult {
	ok: boolean;
	source: string;
	target: string;
	specId: number;
	id?: number;
	error?: string;
}
export async function addLinksBatch(
	cli: OneDevClient,
	inputs: BatchLinkInput[],
	defaultProject?: string
): Promise<{ total: number; succeeded: number; failed: number; results: BatchLinkResult[] }> {
	const results: BatchLinkResult[] = [];
	for (const it of inputs) {
		const sid = it.specId ?? 1;
		try {
			const r = await addLink(cli, {
				source: it.source,
				target: it.target,
				specId: sid,
				defaultProject,
			});
			results.push({ ok: true, source: it.source, target: it.target, specId: r.specId, id: r.id });
		} catch (err) {
			results.push({
				ok: false,
				source: it.source,
				target: it.target,
				specId: sid,
				error: batchItemError(err),
			});
		}
	}
	return {
		total: inputs.length,
		succeeded: results.filter((r) => r.ok).length,
		failed: results.filter((r) => !r.ok).length,
		results,
	};
}

/** 按 relation + 对端引用删除边（#91）：调用方不再需要先 list 再 remove by linkId。 */
export async function removeLinkByRelation(
	cli: OneDevClient,
	params: { ref: string; target: string; relation: LinkRelation; defaultProject?: string }
): Promise<{
	success: boolean;
	ref: string;
	target: string;
	relation: LinkRelation;
	removedLinkIds: number[];
	hint?: string;
}> {
	const { src, tgt } = await resolvePair(cli, params.ref, params.target, params.defaultProject);
	const want = RELATION_DIRECTION[params.relation];
	const links = await cli.get<{ id: number; sourceId: number; targetId: number; specId: number }[]>(
		`/issues/${src.id}/links`
	);
	const removedLinkIds = (Array.isArray(links) ? links : [])
		.filter((l) => {
			const dir = directionOf(l, src.id);
			return l.specId === SPEC_BLOCKS && dir === want && peerIdOf(l, want) === tgt.id;
		})
		.map((l) => l.id);
	for (const id of removedLinkIds) await cli.del(`/issue-links/${id}`);
	return {
		success: removedLinkIds.length > 0,
		ref: params.ref,
		target: params.target,
		relation: params.relation,
		removedLinkIds,
		...(removedLinkIds.length === 0
			? {
					hint: `没有匹配的 link：${params.ref} 在 relation:"${params.relation}" 视角下与 ${params.target} 之间不存在 specId ${SPEC_BLOCKS} 的边（未删除任何东西）`,
				}
			: {}),
	};
}

export async function removeLink(cli: OneDevClient, linkId: number): Promise<void> {
	await cli.del(`/issue-links/${linkId}`);
}
