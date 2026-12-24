/**
 * 建单 / 复用（pi-onedev#195 / 194b 的 create 步骤）。
 *
 * 两件事：
 *   1. marker 命中 ⇒ **复用**目标单（不新建；幂等判据在 `precheckIdempotency`，这里只落实）；
 *   2. 新建 ⇒ 先写"全限定正文 + provenance（含 marker）"——此时目标号未知，把每条引用都
 *      限定到源项目是唯一**零裸号**的写法；拿到新号后由 provenance 步骤写成新号正文。
 *
 * 字段只写目标有同名规格且取值合法的（`buildFieldsSection` 判据），缺失规格的留报告，
 * **绝不自动创建**字段/选项。
 */
import type { OneDevClient } from "../client.js";
import { OneDevError } from "../client.js";
import { createIssue } from "../issues/create.js";
import type { Issue, IssueFields } from "../types.js";
import type { EstimatedTimeOutcome, IterationOutcome } from "./apply-types.js";
import { applyEstimatedTime, applyIterations } from "./apply-writes.js";
import type { Snapshot } from "./plan-read.js";
import { NON_PRESERVABLE } from "./plan-shared.js";
import type { TargetCatalog } from "./plan-specs.js";
import { buildFieldsSection } from "./plan-specs.js";
import type { MigrationMarker } from "./provenance.js";
import { provenanceBlock } from "./provenance.js";
import { rewriteIssueRefs } from "./refs.js";

export interface PlannedTarget {
	snap: Snapshot;
	marker: MigrationMarker;
	provenance: string;
	ref: string;
	id: number;
	number: number;
	reused: boolean;
	/** 目标有同名规格、取值合法的字段名。 */
	fields: string[];
	/** 因缺规格/取值不合法而未写的字段名。 */
	skippedFields: string[];
	/** 迭代排期结果（零损失项，评审 P1-1）。 */
	iterations: IterationOutcome;
	/** 预估工时结果（零损失项，评审 P1-1）。 */
	estimatedTime: EstimatedTimeOutcome;
}

export interface CreateTargetsParams {
	idem: ReadonlyArray<{ snap: Snapshot; marker: MigrationMarker; action: string }>;
	target: { id: number; path: string };
	catalog: TargetCatalog;
}

function submitterLabel(id: number | null): string | null {
	return id === null ? null : `user#${String(id)}`;
}

/** 字段写入面：只取 `preserved`（目标有规格且取值合法）里的非空值。 */
function pickFields(
	fields: IssueFields,
	preserved: readonly string[]
): Record<string, unknown> | null {
	const out: Record<string, unknown> = {};
	for (const name of preserved) {
		const value = fields[name];
		if (value !== null && value !== undefined) out[name] = value;
	}
	return Object.keys(out).length === 0 ? null : out;
}

/** 复用目标：按 marker 在目标项目里定位（预检已证明存在，这里只取 wire 形状）。 */
async function findReusedTarget(
	cli: OneDevClient,
	targetPath: string,
	marker: MigrationMarker
): Promise<Issue> {
	const rows = await cli.getPaged<Issue>("/issues", {
		query: `"Project" is "${targetPath}" and "Description" contains "${marker.raw}"`,
	});
	const hit = rows.find((row) => (row.description ?? "").includes(marker.raw));
	if (hit === undefined)
		throw new OneDevError(
			`幂等复用失败：目标项目里找不到带 ${marker.raw} 的工单`,
			undefined,
			true,
			{
				code: "CONFLICT",
				hint: "预检说 reuse，回读却找不到 —— 目标单可能刚被删除/编辑；重跑 dryRun 再看",
			}
		);
	return hit;
}

/**
 * 同 fork root 判定（跟服务端 `isSelfOrAncestorOf` 同一判据）：迭代项目必须是**目标项目的自/祖先**。
 * `projectPath === null`（wire 没带 project）⇒ 不猜：交给服务端裁决（不归入 outOfScope）。
 */
function iterationScope(
	snap: Snapshot,
	targetPath: string
): { inScope: number[]; outOfScope: number[] } {
	const inScope: number[] = [];
	const outOfScope: number[] = [];
	for (const it of snap.iterations) {
		const compatible =
			it.projectPath === null
				? true
				: targetPath === it.projectPath || targetPath.startsWith(`${it.projectPath}/`);
		if (compatible) inScope.push(it.id);
		else outOfScope.push(it.id);
	}
	return { inScope, outOfScope };
}

/** 建单期把排期/预估工时一并落下（#194 §3.3 / 评审 P1-1）；失败只降级，不弄死迁移。 */
async function carryScheduling(
	cli: OneDevClient,
	p: { snap: Snapshot; ref: string; targetPath: string }
): Promise<{ iterations: IterationOutcome; estimatedTime: EstimatedTimeOutcome }> {
	const scope = iterationScope(p.snap, p.targetPath);
	const scheduled = await applyIterations(cli, { ref: p.ref, iterationIds: scope.inScope });
	const iterations: IterationOutcome = {
		source: p.snap.iterations.map((it) => it.id),
		applied: scheduled.error === null ? scope.inScope : [],
		outOfScope: scope.outOfScope,
		error: scheduled.error,
	};
	if (!p.snap.estimatedTimeVisible)
		return {
			iterations,
			estimatedTime: {
				minutes: null,
				status: "skipped",
				detail: "ownEstimatedTime 不可见（time tracking 未启用或无权限）",
			},
		};
	if (p.snap.estimatedTime === null || p.snap.estimatedTime <= 0)
		return {
			iterations,
			estimatedTime: { minutes: p.snap.estimatedTime, status: "skipped", detail: "源无预估工时" },
		};
	const written = await applyEstimatedTime(cli, {
		ref: p.ref,
		minutes: p.snap.estimatedTime,
	});
	return {
		iterations,
		estimatedTime: {
			minutes: p.snap.estimatedTime,
			status: written.error === null ? "applied" : "failed",
			detail: written.error,
		},
	};
}

export async function createOrReuseTargets(
	cli: OneDevClient,
	params: CreateTargetsParams
): Promise<PlannedTarget[]> {
	const out: PlannedTarget[] = [];
	for (const entry of params.idem) {
		const { snap, marker } = entry;
		const provenance = provenanceBlock({
			marker: marker.raw,
			sourceRef: snap.brief.ref,
			submittedAt: snap.submitDate,
			submitter: submitterLabel(snap.submitterId),
			nonPreservable: NON_PRESERVABLE,
		});
		const fieldSection = buildFieldsSection(snap.fields, params.catalog);
		const skippedFields = [
			...new Set([
				...fieldSection.missingSpecs.map((g) => g.field),
				...fieldSection.missingValues.map((g) => g.field),
			]),
		].sort((x, y) => x.localeCompare(y));
		let id: number;
		let number: number;
		let reused = false;
		if (entry.action === "reuse") {
			const wire = await findReusedTarget(cli, params.target.path, marker);
			id = wire.id;
			number = wire.number;
			reused = true;
		} else {
			const qualified = rewriteIssueRefs(snap.description, {
				sourceProject: snap.brief.project,
				mappings: [{ from: snap.brief.number, to: null }],
			}).text;
			const fields = pickFields(snap.fields, fieldSection.preserved);
			const created = await createIssue(cli, {
				projectId: params.target.id,
				title: snap.brief.title,
				description: `${qualified}\n\n${provenance}`,
				...(fields === null ? {} : { fields }),
				...(snap.confidential ? { confidential: true } : {}),
			});
			const wire = await cli.get<Issue>(`/issues/${String(created.id)}`);
			id = created.id;
			number = typeof created.number === "number" ? created.number : wire.number;
		}
		out.push({
			snap,
			marker,
			provenance,
			ref: `${params.target.path}#${String(number)}`,
			id,
			number,
			reused,
			fields: fieldSection.preserved,
			skippedFields,
			...(await carryScheduling(cli, {
				snap,
				ref: `${params.target.path}#${String(number)}`,
				targetPath: params.target.path,
			})),
		});
	}
	return out;
}
