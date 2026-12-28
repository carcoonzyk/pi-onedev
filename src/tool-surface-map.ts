/**
 * 工具面**判决面**：26 个能力槽 → 10 叶（pi-onedev#211；#204 24 槽 × 8 叶终态 + #248 migrate 第 9 叶 + #267 settings 第 10 叶；判决来源 `#204` resolution 13558 §3、
 * `#209` resolution 13561 §2）。
 *
 * ---------------------------------------------------------------------------
 * 为什么"判决"与"事实"分居两个文件
 * ---------------------------------------------------------------------------
 * **事实**（今天注册了哪 8 个工具、每个工具的 `action` 枚举）在
 * `test/support/tool-surface-golden.json`，唯一写入口 `npm run gen:golden`（`#111`）。
 * **判决**（某个 action 归哪个叶）是人的裁定，**推不出来** —— 它属于本文件。
 * `#209` 决议：二者**交叉校验**而不是合并成一份。合并的代价是把判据混进事实快照：
 * 改一次归属就要重锚 golden，快照语义被污染，而且"归属变了"会在 diff 里伪装成"注册面变了"。
 *
 * 派生链**单向**（`#209` resolution 13561 末段）：
 * ```text
 * golden（事实：action 枚举）
 *   └→ src/tool-surface-map.ts（判决：槽 → 叶）      ← 本文件
 *        └→ 举证表（语义：人填三列）
 *             └→ lint:surface 出结论 → gate.sh 一腿（#203）
 * 禁止反向：map 不得回写 golden；举证不得影响 map 生成
 * ```
 * 落地形态：`scripts/gen-tool-surface-golden.mjs`（golden 的唯一写入口）在**写盘之前**
 * 用本文件的 `slotCensus` 交叉校验；不一致 ⇒ 退出码 1 且 golden **零字节改动**。
 * 本模块是纯数据 + 纯函数：不 import 任何模块、不碰 fs —— "回写"在结构上不成立。
 *
 * ---------------------------------------------------------------------------
 * 槽的身份怎么来（为什么是 `onedev_issue.search` 而不是 `search`）
 * ---------------------------------------------------------------------------
 * 槽 id = 今日的**事实坐标**：`<工具名>.<action>`；无 action 开关的工具（`onedev_frontier`
 * 是单动作探针）直接用工具名。这样 golden 的 `parameters.properties.action` 能**机械地**
 * 枚举出槽全集，交叉校验不需要第二份手写清单，也不需要人眼对照。叶名才是判决。
 *
 * **槽 id 跟着工具名走**（pi-onedev#214 落地时的事实迁移）：act 拆成 5 叶后，
 * `onedev_act.pulls` → `onedev_pull`（单动作叶无 action 开关），`onedev_act.audit` →
 * `onedev_plan.audit`（plan/meta 仍是多动作叶），`onedev_ready` → `onedev_frontier`。
 * **判决不动**（槽仍属同一叶），变的只是事实坐标 —— 这正是"判决与事实分居"的收益：
 * 迁移只改坐标，配额与覆盖对账照旧抓缺口。
 */

/**
 * 10 个叶（`#204` resolution 13558 §3 的 24×8 表 + #248 移植的 migrate 叶 + #267 settings 叶；总和 10+4+1+1+1+4+2+1+1+1 = 26）。
 *
 * 顺序 = 决议里的书写顺序（`issue`/`comment` 保留 → 前沿探针 → 平台运维 → 元 → 附件 → migrate）。
 * 这张表是**叶全集**：`slotCensus` 用它判"孤儿叶"（有叶无槽 ⇒ 红）。
 */
export const TOOL_SURFACE_LEAVES = [
	"issue",
	"comment",
	"frontier",
	"pull",
	"build",
	"plan",
	"meta",
	"attach",
	"migrate",
	"settings",
] as const;

export type ToolSurfaceLeaf = (typeof TOOL_SURFACE_LEAVES)[number];

/**
 * 叶 → 目标工具名（`#204` resolution 13558 §4：命名规则统一为 `onedev_<对象>`，
 * `ready → frontier`，`act` 消失；**硬切、不留 alias** —— alias 会造出第二条路径到同一意图）。
 *
 * 键集由 `satisfies Record<ToolSurfaceLeaf, string>` 钉死：少一行/多一行都是编译错误，
 * 不需要额外守卫。值侧"旧名不残留"（不得出现 `onedev_ready` / `onedev_act`）由守卫判红。
 */
export const LEAF_TOOL_NAMES = {
	issue: "onedev_issue",
	comment: "onedev_comment",
	frontier: "onedev_frontier",
	pull: "onedev_pull",
	build: "onedev_build",
	plan: "onedev_plan",
	meta: "onedev_meta",
	attach: "onedev_attach",
	migrate: "onedev_migrate",
	settings: "onedev_settings",
} as const satisfies Record<ToolSurfaceLeaf, string>;

/**
 * **26 槽 → 10 叶**（单一事实源；原 `#204` 24 槽 × 8 叶终态 + 第 9 叶 migrate + 第 10 叶 settings）。左值必须是 golden 能机械枚举出的真实槽 ——
 * 幽灵槽（golden 里没有）与未归位槽（golden 有、这里没有）两个方向都由 `slotCensus` 判红。
 *
 * 对象字面量的键天然唯一 ⇒ "无重复"不需要运行时检查；"无孤儿"由 `TOOL_SURFACE_LEAVES`
 * 反查。（叶归属**是否正确**是语义判断，机器不装懂 —— 与 `#209` §3「填错语义只能 reviewer 判」
 * 同一条纪律：机器守键集与覆盖，人守语义。）
 */
export const SLOT_TO_LEAF = {
	// issue 叶（10）：工单域 7 个 action + claim/link/search（pi-onedev#213 已回并到 `onedev_issue`，
	// 槽 id 跟着工具名走 —— 槽是**事实坐标**，工具改名/搬家当槽跟着改，叶（判决）不动）。
	"onedev_issue.get": "issue",
	"onedev_issue.create": "issue",
	"onedev_issue.update": "issue",
	"onedev_issue.close": "issue",
	"onedev_issue.reopen": "issue",
	"onedev_issue.list": "issue",
	"onedev_issue.template": "issue",
	"onedev_issue.claim": "issue",
	"onedev_issue.link": "issue",
	"onedev_issue.search": "issue",
	// comment 叶（4）：`edit` 更正 + `delete` 墓碑是独立信封（`#204` §4 保留举证）。
	"onedev_comment.add": "comment",
	"onedev_comment.list": "comment",
	"onedev_comment.edit": "comment",
	"onedev_comment.delete": "comment",
	// frontier 叶（1）：`onedev_frontier` 无 action 开关，仍是 1 槽（`#204` §4：ready → frontier 硬切）。
	onedev_frontier: "frontier",
	// 平台运维域按实体分叶：pull / build / plan（iterations+projects+worklog+audit）/ attach。
	// 单动作叶（pull / build / attach）**不设** action 开关 ⇒ 槽 id 就是工具名（同 frontier 的形态）。
	onedev_pull: "pull",
	onedev_build: "build",
	"onedev_plan.iterations": "plan",
	"onedev_plan.projects": "plan",
	"onedev_plan.worklog": "plan",
	"onedev_plan.audit": "plan",
	onedev_attach: "attach",
	// migrate 叶（1）：`onedev_migrate` 无 action 开关（dryRun 是取值不是 action），第 9 叶（#195/#196 移植）。
	onedev_migrate: "migrate",
	// settings 叶（1）：`onedev_settings` 无 action 开关（dryRun 是取值不是 action），第 10 叶（#267）。
	onedev_settings: "settings",
	// 元/会话域（2）：`#210` 举证成立（不同信封 + 收益 > 代价），独立成 `onedev_meta` 叶。
	"onedev_meta.context": "meta",
	"onedev_meta.schema": "meta",
} as const satisfies Record<string, ToolSurfaceLeaf>;

type ToolSurfaceSlot = keyof typeof SLOT_TO_LEAF;

/**
 * 每个叶**应有多少槽**（取自 `#204` resolution 13558 §3 的算术 10/4/1/1/1/4/2/1 = 24，再加 #248 的 `migrate: 1` 与 #267 的 `settings: 1` ⇒ 26）。
 *
 * 它不是第二份槽清单（槽清单只有 `SLOT_TO_LEAF` 一处），而是**决议里的分叶配额**：覆盖对账
 * 只能抓"多/少一个槽"，抓不到"把一个槽搬到别的叶"（集合没变）。配额让跨叶搬运当场出声。
 * 已声明的边界：**等大叶之间**的搬运（pull ↔ build、frontier ↔ attach）配额看不出来 ——
 * 那仍属语义判断，只能 reviewer 判（`#209` §3）。不掩盖，写在纸上。
 */
const LEAF_SLOT_QUOTA = {
	issue: 10,
	comment: 4,
	frontier: 1,
	pull: 1,
	build: 1,
	plan: 4,
	meta: 2,
	attach: 1,
	migrate: 1,
	settings: 1,
} as const satisfies Record<ToolSurfaceLeaf, number>;

/**
 * 交叉校验结果。空 `unmapped` + 空 `ghost` + 空 `orphanLeaves` + 空 `duplicated` +
 * 空 `quotaViolations` ⇔ 一致。
 */
export interface SlotCensus {
	/** golden 派生出、`SLOT_TO_LEAF` 里没有的槽（"golden 出现未归位槽" ⇒ 红）。 */
	unmapped: string[];
	/** `SLOT_TO_LEAF` 里有、golden 没派生的槽（"map 出现幽灵槽" ⇒ 红）。 */
	ghost: string[];
	/** 没有任何槽的叶（孤儿叶 ⇒ 红）。 */
	orphanLeaves: ToolSurfaceLeaf[];
	/** golden 侧重复派生的槽（同一 action 写两遍 ⇒ 红；防"重复也全等"的假绿）。 */
	duplicated: string[];
	/** 与 `LEAF_SLOT_QUOTA` 不符的叶（"叶 ⊆ 槽"仍成立的搬运 ⇒ 红，形如 `issue: 9 ≠ 10`）。 */
	quotaViolations: string[];
	/** golden 派生的槽数（去重后）；与 `mappedCount` 一起构成"正好 26"的可读证据。 */
	derivedCount: number;
	/** `SLOT_TO_LEAF` 的槽数。 */
	mappedCount: number;
}

/**
 * 把 golden 派生的槽全集与 `SLOT_TO_LEAF` 做**双向**对账。
 *
 * 纯函数：`derived` 由调用方从 golden 的 action 枚举机械枚举（见
 * `test/support/tool-surface-census.ts`），本函数不读盘 ⇒ 守卫可以把"变异过的 golden"
 * 直接喂进来驱动两个方向的红，而不必改源码或改基线。
 */
export function slotCensus(derived: readonly string[]): SlotCensus {
	const mapped = Object.keys(SLOT_TO_LEAF);
	const mappedSet = new Set(mapped);
	const derivedSet = new Set(derived);
	const usedLeaves = new Set<ToolSurfaceLeaf>(Object.values(SLOT_TO_LEAF));
	const actualPerLeaf = Object.fromEntries(TOOL_SURFACE_LEAVES.map((leaf) => [leaf, 0])) as Record<
		ToolSurfaceLeaf,
		number
	>;
	for (const leaf of Object.values(SLOT_TO_LEAF)) actualPerLeaf[leaf] += 1;
	const seen = new Set<string>();
	const duplicated = new Set<string>();
	for (const slot of derived) {
		if (seen.has(slot)) duplicated.add(slot);
		seen.add(slot);
	}
	return {
		unmapped: [...derivedSet].filter((s) => !mappedSet.has(s)).sort(),
		ghost: mapped.filter((s) => !derivedSet.has(s)).sort(),
		orphanLeaves: TOOL_SURFACE_LEAVES.filter((l) => !usedLeaves.has(l)),
		duplicated: [...duplicated].sort(),
		quotaViolations: TOOL_SURFACE_LEAVES.filter(
			(leaf) => actualPerLeaf[leaf] !== LEAF_SLOT_QUOTA[leaf]
		).map((leaf) => `${leaf}: ${actualPerLeaf[leaf]} ≠ ${LEAF_SLOT_QUOTA[leaf]}`),
		derivedCount: derivedSet.size,
		mappedCount: mapped.length,
	};
}

/** 一致 ⇔ 五个缺口清单全空（不做"数量相等即可"的弱判据：数量相等但集合不同必须红）。 */
export function censusOk(census: SlotCensus): boolean {
	return (
		census.unmapped.length === 0 &&
		census.ghost.length === 0 &&
		census.orphanLeaves.length === 0 &&
		census.duplicated.length === 0 &&
		census.quotaViolations.length === 0
	);
}

/**
 * 旧 10 面 → 今日槽位核对（`#204` resolution 13558 §5，票面 DoD 要求本表随 map 同文件）。
 *
 * 每一行的 `slots` 必须是 `SLOT_TO_LEAF` 的**真实键**且叶与 `leaf` 一致 —— 守卫双向对账，
 * 于是"表里点了一个不存在的槽"与"表漏了一面"都判红（`#209` §3 的键集守卫形态）。
 */
export interface LegacyFaceCheck {
	/** 旧 10 面之一（旧版工具名，无 `onedev_` 前缀）。 */
	face: string;
	/** 今日承载它的槽（真实槽 id）。 */
	slots: readonly ToolSurfaceSlot[];
	/** 这些槽所属的叶（必须与每个槽的叶一致）。 */
	leaf: ToolSurfaceLeaf;
	/** 面的完整性：`exact` 全等 / `split` 拆到多槽 / `narrowed` 收窄（须写清丢了什么）。 */
	shape: "exact" | "split" | "narrowed";
	/** 收窄或拆分的落点说明；`exact` 面写 `null`（"无话可说"要显式，不留空串）。 */
	note: string | null;
}

/** 旧 10 面名全集（清单本身是判据：`LEGACY_FACE_CHECKS` 必须与它**恰好**一一对应）。 */
export const LEGACY_ONEDEV_FACES = [
	"context",
	"projects",
	"pulls",
	"builds",
	"search",
	"iterations",
	"links",
	"issues",
	"comments",
	"assignees",
] as const;

export const LEGACY_FACE_CHECKS: readonly LegacyFaceCheck[] = [
	{ face: "context", slots: ["onedev_meta.context"], leaf: "meta", shape: "exact", note: null },
	{ face: "projects", slots: ["onedev_plan.projects"], leaf: "plan", shape: "exact", note: null },
	{ face: "pulls", slots: ["onedev_pull"], leaf: "pull", shape: "exact", note: null },
	{ face: "builds", slots: ["onedev_build"], leaf: "build", shape: "exact", note: null },
	// `search` 与 `issue list` 查同一对象：`#204` 判据③"每个意图有且仅有最短一条路径"
	// ⇒ 必须消重叠。pi-onedev#213 落法 = 回并 issue 叶 + 两者共用 `issueWindow` 这一条读路径
	// （`src/tools/issue.ts`，信封逐键相同；旧的 `src/search.ts` 第二套 `{count, issues}` 投影已删）。
	{ face: "search", slots: ["onedev_issue.search"], leaf: "issue", shape: "exact", note: null },
	{
		face: "iterations",
		slots: ["onedev_plan.iterations"],
		leaf: "plan",
		shape: "exact",
		note: null,
	},
	{
		face: "links",
		slots: ["onedev_issue.link", "onedev_issue.get"],
		leaf: "issue",
		shape: "split",
		note: '关系边写入 = onedev_issue.link（pi-onedev#213 回并）；关系边读取 = onedev_issue.get(include:["links"]) 字段族',
	},
	{
		face: "issues",
		slots: [
			"onedev_issue.get",
			"onedev_issue.create",
			"onedev_issue.update",
			"onedev_issue.close",
			"onedev_issue.reopen",
			"onedev_issue.list",
			"onedev_issue.template",
		],
		leaf: "issue",
		shape: "exact",
		note: null,
	},
	{
		face: "comments",
		slots: [
			"onedev_comment.add",
			"onedev_comment.list",
			"onedev_comment.edit",
			"onedev_comment.delete",
		],
		leaf: "comment",
		shape: "exact",
		note: null,
	},
	{
		face: "assignees",
		slots: ["onedev_issue.get", "onedev_issue.update", "onedev_issue.claim"],
		leaf: "issue",
		shape: "narrowed",
		note: 'get = issue.get(include:["fields"])；set/clear = issue.update 的 fields.Assignees（整替写入，写后回读）；claim 保留防竞争（already-yours / 返现持有人）。见 ASSIGNEES_CLEAR_VERDICT',
	},
];

/**
 * 旧 10 面里唯一的**待核项**：`assignees.clear`（清空）能否用 `fields.Assignees: []` 表达。
 *
 * 结论：**可表达**，不需要专属 action/槽。实测与一手依据：
 *
 * - 真机（2026-12-13，`www.onedev.test`，pi-onedev#211 自身）：
 *   `onedev_issue({action:"update", fields:{Assignees: []}})` ⇒ `ok:true, updated:["fields"],
 *   fields.Assignees: null`；随后 `get(method:"get_fields")` 回读 `Assignees: null`；
 *   写入侧 `compareFieldReadback` 判相等（`[]` 与 `null` 都归一成空集）。收尾已把该票指派人还原。
 * - 客户端形状校验：`assertFieldsShape` **放行** `[]`（"清空该字段的显式意图"），
 *   但**拒绝** `null`（服务端只认 String/Collection ⇒ `null` 是静默无操作）。所以 `[]` 不只是
 *   "可表达"，它是唯一直达清空语义的写法。
 * - 实例字段池：`Assignees` 是 `allowMultiple:true / allowEmpty:true`
 *   （`test/support/instance-bootstrap-snapshot.json`）；`allowEmpty:false` 的字段传 `[]` 会拿到
 *   含字段名与枚举池的 400 —— 这条由服务端裁决，客户端不抢。
 */
export const ASSIGNEES_CLEAR_VERDICT = {
	verdict: "expressible",
	/** 可表达的确切载荷（守卫把它喂给 `assertFieldsShape`，证明它真的过客户端校验）。 */
	fields: { Assignees: [] },
	evidence:
		"真机 update{fields:{Assignees:[]}} ⇒ fields.Assignees=null 且回读 null（2026-12-13, pi-onedev#211）",
	handling:
		"不设专属槽：迁移后在 onedev_issue.update 的 fields 通道表达；clear 是 update 的一个取值形态，不是一条独立路径",
} as const;
