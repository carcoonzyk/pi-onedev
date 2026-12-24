/**
 * 迁移痕迹（pi-onedev#196 / 决议 #189 §6）。
 *
 * 两件纯事：
 *   1. **幂等 marker** `<!-- pi-onedev:migrated-from:{project}#{number}:{sha8} -->`
 *      —— sha8 = 源快照摘要（键序无关的稳定 JSON 的 sha256 前 8 位）。同源快照 ⇒ 同一个
 *      marker ⇒ 重跑复用；源已变化 ⇒ 同 project#number 但不同 sha8 ⇒ conflict，不静默覆盖。
 *   2. **provenance 块**：源 ref / 提交时间 / 提交人 / 不可保留项清单，写进目标正文尾部。
 *
 * 本模块不建单、不发请求：幂等判定只吃"已有正文"（`evaluateIdempotency`），
 * 只读预检的 HTTP 在 `plan.ts`。
 */
import { createHash } from "node:crypto";

const MIGRATION_MARKER_PREFIX = "<!-- pi-onedev:migrated-from:";
const MIGRATION_MARKER_SUFFIX = " -->";

export interface MigrationMarker {
	project: string;
	number: number;
	sha8: string;
	raw: string;
}

export interface ProvenanceInput {
	sourceRef: string;
	submittedAt: string | null;
	submitter: string | null;
	nonPreservable: readonly string[];
}

export interface IdempotencyEvaluation {
	hit: boolean;
	conflict: boolean;
	marker: MigrationMarker;
	matches: MigrationMarker[];
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 唯一格式源：prefix/suffix 常量 + 三段捕获；改 marker 只需改一处。 */
const MARKER_RE = new RegExp(
	`${escapeRegExp(MIGRATION_MARKER_PREFIX)}([^\\s#]+)#(\\d+):([0-9a-f]{8})${escapeRegExp(MIGRATION_MARKER_SUFFIX)}`,
	"g"
);
const SHA8_RE = /^[0-9a-f]{8}$/;

/** 稳定 JSON：对象键递归排序，数组顺序保留（快照语义：字段顺序不是事实）。 */
function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/** 源快照摘要：同一份快照（键序无关）恒得同一个 8 位 hex。 */
export function sourceSnapshotDigest(snapshot: unknown): string {
	return createHash("sha256").update(stableJson(snapshot), "utf8").digest("hex").slice(0, 8);
}

/** 构造 marker。非法输入直接拒绝（不产出不可解析的痕迹）。 */
export function migrationMarker(input: {
	project: string;
	number: number;
	sha8: string;
}): string {
	const project = input.project.trim();
	if (project.length === 0 || /[\s#]/.test(project)) {
		throw new Error(`migrationMarker: 非法 project ${JSON.stringify(input.project)}`);
	}
	if (!Number.isSafeInteger(input.number) || input.number <= 0) {
		throw new Error(`migrationMarker: 非法 number ${JSON.stringify(input.number)}`);
	}
	if (!SHA8_RE.test(input.sha8)) {
		throw new Error(
			`migrationMarker: sha8 必须是 8 位小写十六进制（实际 ${JSON.stringify(input.sha8)}）`
		);
	}
	return `${MIGRATION_MARKER_PREFIX}${project}#${String(input.number)}:${input.sha8}${MIGRATION_MARKER_SUFFIX}`;
}

/** 全部 marker（按出现顺序；畸形不匹配 ⇒ 空集，绝不猜）。 */
export function findMigrationMarkers(text: string): MigrationMarker[] {
	const out: MigrationMarker[] = [];
	for (const match of text.matchAll(MARKER_RE)) {
		out.push({
			project: match[1],
			number: Number(match[2]),
			sha8: match[3],
			raw: match[0],
		});
	}
	return out;
}

export function parseMigrationMarker(text: string): MigrationMarker | null {
	return findMigrationMarkers(text)[0] ?? null;
}

export interface RelocationPointerInput {
	/** 目标工单引用（`dst/proj#601`）。 */
	targetRef: string;
	/** 源快照 marker（provenance 块里的 `<!-- pi-onedev:migrated-from:... -->`）。 */
	marker: string;
	/** 迁移时间（调用方注入，不在本模块取时钟）。 */
	now: string;
}

/**
 * relocate 的源单指针评论（#189 §1）：关闭 + 留指针，**永不删除**源单。
 * marker 行是续跑判据（`apply-issue` 按 `migrated-pointer-to:` 判断不重复发）。
 */
export function relocationPointerBody(input: RelocationPointerInput): string {
	return [
		"## 已迁移（pi-onedev migrate relocate）",
		"",
		`- 目标工单：\`${input.targetRef}\``,
		`- 源快照 marker：${input.marker}`,
		`- 迁移时间：${input.now}`,
		"",
		"> 本单**保留**：relocate 只关闭 + 留指针，**永不删除**源单。",
		"",
		`<!-- pi-onedev:migrated-pointer-to:${input.targetRef} -->`,
	].join("\n");
}

/**
 * provenance 块（含 marker 一行）。marker 必须在块内：搜索只剩一处真相。
 */
export function provenanceBlock(input: ProvenanceInput & { marker: string }): string {
	if (parseMigrationMarker(input.marker) === null) {
		throw new Error("provenanceBlock: marker 不是合法迁移 marker");
	}
	const lines = [
		"---",
		"",
		"### 迁移溯源（pi-onedev migrate）",
		"",
		input.marker,
		"",
		`- 源工单：\`${input.sourceRef}\``,
		`- 源提交时间：${input.submittedAt === null ? "（不可读）" : `\`${input.submittedAt}\``}（迁移后不可保留原值）`,
		`- 源提交人：${input.submitter === null ? "（不可读）" : `\`${input.submitter}\``}（迁移后 submitter 为执行迁移的账号）`,
		"- 不可保留项：",
		...input.nonPreservable.map((item) => `  - ${item}`),
		"",
	];
	return lines.join("\n");
}

/**
 * 幂等判定：在已有正文里找同一 `project#number` 的 marker。
 * 任一 marker 的 sha8 与本次相同 ⇒ reuse（conflict=false）；只有不同的 ⇒ conflict=true。
 */
export function evaluateIdempotency(
	texts: readonly (string | null | undefined)[],
	marker: MigrationMarker
): IdempotencyEvaluation {
	const matches: MigrationMarker[] = [];
	for (const text of texts) {
		if (typeof text !== "string" || text.length === 0) continue;
		for (const found of findMigrationMarkers(text)) {
			if (found.project === marker.project && found.number === marker.number) matches.push(found);
		}
	}
	return {
		hit: matches.length > 0,
		conflict: matches.length > 0 && !matches.some((m) => m.sha8 === marker.sha8),
		marker,
		matches,
	};
}
