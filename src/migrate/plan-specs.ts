/**
 * 目标项目规格读取与三节对账（pi-onedev#196）。规格缺失 ⇒ 报告项，**绝不自动创建**。
 *
 * 端点的权限事实（#73 一手实测）：字段/链接名走 `/tod/*`（登录即可）；状态与结构化枚举
 * 走 `/settings/issue`（管理员）。403/404 只降级成 degradation，不把 dry-run 弄死。
 */
import type { OneDevClient } from "../client.js";
import { resolveProject } from "../projects.js";
import { schemaIssueSettings } from "../schema-rules.js";
import { schemaFields, schemaLinks } from "../schema.js";
import type { IssueLink } from "../types.js";
import type { Snapshot } from "./plan-read.js";
import type {
	Degradation,
	FieldGap,
	FieldsSection,
	IterationPlanItem,
	LinkItem,
	LinksSection,
	SchedulingSection,
	StatesSection,
	TargetProjectBrief,
} from "./plan-types.js";

export interface TargetCatalog {
	project: TargetProjectBrief;
	fieldNames: string[] | null;
	fieldChoices: Map<string, string[] | null>;
	choicesSource: string | null;
	states: string[] | null;
	linkNames: string[] | null;
	degradations: Degradation[];
}

export async function readTargetCatalog(
	cli: OneDevClient,
	targetProject: string
): Promise<TargetCatalog> {
	const wire = await resolveProject(cli, targetProject);
	const fields = await schemaFields(cli);
	const settings = await schemaIssueSettings(cli);
	const links = await schemaLinks(cli);
	const degradations: Degradation[] = [];
	const fieldChoices = new Map<string, string[] | null>();
	if (fields.ok) {
		for (const f of fields.fields) {
			fieldChoices.set(f.name, f.choices === null ? null : f.choices.map((c) => c.value));
		}
	} else {
		degradations.push({
			kind: "field-specs-unreadable",
			detail: `${fields.diagnosis}（${fields.hint ?? "无提示"}）`,
		});
	}
	if (!settings.ok) {
		degradations.push({
			kind: "state-specs-unreadable",
			detail: `${settings.diagnosis}（${settings.hint ?? "无提示"}）`,
		});
	}
	if (!links.ok) {
		degradations.push({ kind: "link-specs-unreadable", detail: links.diagnosis });
	}
	degradations.push({
		kind: "link-spec-ids-unreadable",
		detail:
			"服务端无 link-spec 枚举端点（/~api/link-specs → 404）；/tod/get-valid-issue-links 只给名字。" +
			"因此 specId→name 的同名规格校验无法在 dry-run 证明，apply 前须人工核对实例 link 规格。",
	});
	return {
		project: { id: wire.id, path: wire.path },
		fieldNames: fields.ok ? fields.fields.map((f) => f.name) : null,
		fieldChoices,
		choicesSource: fields.ok ? fields.choicesSource : null,
		states: settings.ok ? settings.stateSpecs : null,
		linkNames: links.ok ? links.links : null,
		degradations,
	};
}

export function buildFieldsSection(
	values: Record<string, unknown>,
	catalog: TargetCatalog
): FieldsSection {
	const source = Object.entries(values)
		.map(([name, value]) => ({ name, value }))
		.sort((a, b) => a.name.localeCompare(b.name));
	const targetFields = catalog.fieldNames;
	const missingSpecs: FieldGap[] = [];
	const missingValues: FieldGap[] = [];
	const preserved: string[] = [];
	for (const { name, value } of source) {
		if (targetFields !== null && !targetFields.includes(name)) {
			missingSpecs.push({ field: name, reason: "target-field-missing" });
			continue;
		}
		const choices = catalog.fieldChoices.get(name) ?? null;
		const values = Array.isArray(value) ? value : [value];
		const bad = choices === null ? [] : values.filter((v) => !choices.includes(String(v)));
		if (bad.length > 0) {
			missingValues.push({ field: name, value: bad, reason: "choice-not-in-target" });
			continue;
		}
		preserved.push(name);
	}
	return {
		applicable: true,
		source,
		targetFields,
		preserved,
		missingSpecs,
		missingValues,
		choicesSource: catalog.choicesSource,
	};
}

export function buildStatesSection(sourceState: string, catalog: TargetCatalog): StatesSection {
	const targetStates = catalog.states;
	const missingSpecs: FieldGap[] =
		targetStates !== null && !targetStates.includes(sourceState)
			? [{ field: sourceState, reason: "target-state-missing" }]
			: [];
	return {
		applicable: true,
		source: sourceState,
		targetStates,
		preserved: targetStates === null ? null : missingSpecs.length === 0,
		missingSpecs,
	};
}

/**
 * 排期/预估工时计划分节（评审 P1-1：这是 #189 §2 零损失清单里的两项）。
 *
 * 可搬迁性判据跟服务端一致：迭代项目必须是**目标工单项目的自/祖先**
 * （`Iteration.getProject().isSelfOrAncestorOf(issue.getProject())`，否则 406）。
 * 迭代 wire 未带 project ⇒ `null`（不猜，交给服务端裁决）。
 */
export function buildSchedulingSection(snap: Snapshot, targetPath: string): SchedulingSection {
	const items: IterationPlanItem[] = snap.iterations.map((it) => ({
		id: it.id,
		name: it.name,
		projectPath: it.projectPath,
		targetCompatible:
			it.projectPath === null
				? null
				: targetPath === it.projectPath || targetPath.startsWith(`${it.projectPath}/`),
	}));
	return {
		iterations: {
			applicable: true,
			total: items.length,
			preserved: items.some((i) => i.targetCompatible === null)
				? null
				: items.filter((i) => i.targetCompatible === true).length,
			items,
			error: snap.iterationsError,
			note: "服务端要求迭代项目是工单项目的自/祖先（同 fork root）；跨 fork root 只报告不猜",
		},
		estimatedTime: {
			applicable: true,
			minutes: snap.estimatedTime,
			visible: snap.estimatedTimeVisible,
			note: "ownEstimatedTime 仅在开启 time tracking 且 token 可访问时间跟踪时出现在 GET /issues/{id}",
		},
	};
}

/** comment scope 不迁移工单排期/预估工时（分节显式 applicable:false，不是静默缺省）。 */
export function emptySchedulingSection(): SchedulingSection {
	return {
		iterations: {
			applicable: false,
			total: 0,
			preserved: null,
			items: [],
			error: null,
			note: "scope=comment 不迁移工单排期",
		},
		estimatedTime: {
			applicable: false,
			minutes: null,
			visible: false,
			note: "scope=comment 不改目标工单的预估工时",
		},
	};
}

export function buildLinksSection(
	links: readonly IssueLink[],
	thisId: number,
	catalog: TargetCatalog
): LinksSection {
	const items: LinkItem[] = links.map((l) => ({
		specId: l.specId,
		direction:
			l.sourceId === thisId && l.targetId !== thisId
				? "outgoing"
				: l.targetId === thisId && l.sourceId !== thisId
					? "incoming"
					: null,
		peerId: l.sourceId === thisId ? l.targetId : l.sourceId,
	}));
	return {
		applicable: true,
		total: items.length,
		items,
		targetLinkNames: catalog.linkNames,
		verified: false,
		missingSpecs: [],
		note:
			"specId 只用于写边；/tod/get-valid-issue-links 只回名字，REST 无 id 目录 ⇒ " +
			"目标实例是否配了同名规格不能由 dry-run 证明（见 degradations.link-spec-ids-unreadable）。",
	};
}

export function emptySpecSection(): {
	fields: FieldsSection;
	states: StatesSection;
	links: LinksSection;
} {
	return {
		fields: {
			applicable: false,
			source: [],
			targetFields: null,
			preserved: [],
			missingSpecs: [],
			missingValues: [],
			choicesSource: null,
		},
		states: {
			applicable: false,
			source: null,
			targetStates: null,
			preserved: null,
			missingSpecs: [],
		},
		links: {
			applicable: false,
			total: 0,
			items: [],
			targetLinkNames: null,
			verified: false,
			missingSpecs: [],
			note: "scope=comment 不迁移工单字段/状态/链接",
		},
	};
}
