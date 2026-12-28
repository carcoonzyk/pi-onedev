/**
 * `pi-app-drawer` 接缝 —— 本扩展对外露出面的**唯一入口**（pi-onedev#200 / pi-app-drawer#20 决策 2、3B）。
 *
 * ---------------------------------------------------------------------------
 * 为什么是一座「零依赖桥」而不是 import 抽屉
 * ---------------------------------------------------------------------------
 * 桥住在 `globalThis[Symbol.for("pi-app-drawer.v1")]`（抽屉侧 `bridge.ts` 的契约），自带方法，
 * 于是插件**不 import 抽屉、不要求抽屉先加载**：加载顺序无关。本文件只按符号读，不复制
 * 抽屉的归一/校验（那是抽屉的事实源，归它管）；我们只负责把 `AppManifestInput` 递进入队。
 *
 * ---------------------------------------------------------------------------
 * 双相幂等上架（决策 2）
 * ---------------------------------------------------------------------------
 *  - **相 1 `register(api)`**：桥若已在场，立刻入队——插件先于抽屉加载也能被认领。
 *  - **相 2 `session_start`**：幂等补注册 + **终检**。桥缺席或未被认领 ⇒ 宿主通知面报错，
 *    不退回 `before_agent_start` 静默注入系统提示词，也不锁死单工具隔离调用。
 * 幂等的键是**桥对象**（`WeakSet`），不是进程：抽屉重载换了新桥状态时对新桥重上一次；
 * 同一座桥则只入队一次（重复入队会迫使抽屉侧仲裁同 id 重复）。
 *
 * ---------------------------------------------------------------------------
 * 宪法搬家，不是复制（决策 3B / ADR #11）
 * ---------------------------------------------------------------------------
 * 《OneDev 施工闭环宪法》原本经 `before_agent_start` 常驻系统提示词（1413B，每轮都付token）。
 * 现在它是本 App 的 `mustReadRules`（`guardPolicy: "block_once"` ⇒ 首次调用该 App 工具时按需
 * 投递一次）。原文仍只住在 `protocol.ts`（`ONEDEV_PROTOCOL_SECTION`），本文件**引用**它；
 * 若哪天有人在这里抄一份，判据会抓到两份文本不等。
 */
import { fileURLToPath } from "node:url";

import { ONEDEV_PROTOCOL_SECTION } from "./protocol.js";
import { LEAF_TOOL_NAMES, TOOL_SURFACE_LEAVES, type ToolSurfaceLeaf } from "./tool-surface-map.js";
import { EXPECTED_ONEDEV_TOOLS } from "./tool-surface.js";

/** App id（抽屉注册表的键；同名异源会被抽屉仲裁）。 */
const APP_ID = "onedev";
/** ADR #11 的 5 大分组之一。 */
const APP_GROUP = "研发协作";
/** 桥接契约版本（抽屉侧 `BRIDGE_VERSION`）。 */
const BRIDGE_VERSION = 1;
const BRIDGE_KEY = "pi-app-drawer.v1";
const BRIDGE_SYMBOL: symbol = Symbol.for(BRIDGE_KEY);
/** 非符号别名通道（与抽屉的 `BRIDGE_ALIAS` 同源；两侧必须指向同一状态）。 */
const BRIDGE_ALIAS = "__piAppDrawer";

const SKILL_NAME = "pi-onedev";

/**
 * 说明书路径：**从本模块自身位置推导**（`dist/app-drawer.js` → `../skills/…`），
 * 不硬编码任何安装绝对路径——插件装在 `~/.pi/agent/npm/...` 还是仓内工作树都能自证。
 */
const SKILL_PATH = fileURLToPath(new URL("../skills/pi-onedev/SKILL.md", import.meta.url));

/** 说明书引用（抽屉只存 name/path/summary，正文由 `/appskills` 按需 `read`）。 */
interface AppSkillRef {
	readonly name: string;
	readonly path: string;
	readonly summary?: string;
}

/** 抽屉归一前的清单（4 必填 + 本扩展用到的可选字段；归一与校验归抽屉）。 */
interface AppManifestInput {
	readonly id: string;
	readonly title: string;
	readonly group: string;
	readonly summary: string;
	readonly tools: readonly string[];
	readonly keywords: readonly string[];
	/**
	 * 叶级入口词（抽屉 #84 归一面 / #85 索引槽）：`工具真名 → 词表`。
	 * 归一与校验归抽屉（键必须 ⊆ `tools`），本仓只按定稿表填值——见 `LEAF_KEYWORDS`。
	 */
	readonly leafKeywords: Readonly<Record<string, readonly string[]>>;
	readonly skills: readonly AppSkillRef[];
	readonly mustReadRules: string;
	readonly guardPolicy: "block_once";
	readonly schemaVersion: typeof BRIDGE_VERSION;
}

/**
 * 声明面定稿（pi-onedev#215 = 逐字照抄 `#205` resolution 评论 13563）。
 *
 * - `SUMMARY`：**两句**定稿。首句「治理 OneDev 工单、评论与平台资源」是 5C 的 R1 靶
 *   （动作词「治理」在族内）；细节退到第二句，只作检索词库（叶文档继承整段）。
 * - `KEYWORDS`：**六词**定稿。`claim` 已删 —— 它是 `onedev_issue` 的 **action 枚举名**，
 *   不是「用户会怎么叫它」，且挤占 R3 的 ascii 配额；动作词下沉到叶级 `LEAF_KEYWORDS`。
 * - `alts`：**刻意不声明**（连键都不出现）。resolution §3 的触发条件是「出现真实替代对象」；
 *   拿 `alts` 承载旧工具名会静默悬空（未解析只告警不阻断），故旧名走硬切（`#204`）。
 */
const SUMMARY =
	"治理 OneDev 工单、评论与平台资源。工单生命周期、子母工单拓扑、Wayfinder 前沿探针、运维与工时。";

/**
 * 10 叶 `leafKeywords` 定稿表（pi-onedev#220 = `#215` 原表 + 逐叶补纯 ASCII 英文写法；#248 增 migrate 一叶；#267 增 settings 一叶）。
 *
 * 键是**叶名**而不是工具名：叶名 → 工具真名的唯一映射住在 `tool-surface-map.ts`
 * （`LEAF_TOOL_NAMES`/`TOOL_SURFACE_LEAVES`）。本表因此只需与叶全集同域，
 * 工具名在 `buildLeafKeywords` 里由真相源派生 —— 「`onedev_issue`」这类硬编码不会出现第二份。
 *
 * 两条口径（`#220`）：
 *  ① 每叶 **≥1 条纯 ASCII** 英文入口词 —— 抽屉 R3 的双语判据（`#45`）此前在本 App 只有
 *    `PR` / `link spec` 两处命中，中文 query 之外一律检索不到这 8 片叶。
 *  ② 英文写法是**用户会怎么叫它**（issue / comment / frontier …），不是工具名本身：
 *    「工具名不进 keywords」由 `lint:surface` 的 P4 拿全体入口词 × 全体工具名全域比对。
 */
const LEAF_KEYWORDS: Readonly<Record<ToolSurfaceLeaf, readonly string[]>> = Object.freeze({
	issue: Object.freeze([
		"工单",
		"子母工单",
		"拆单",
		"关单",
		"认领",
		"指派",
		"关系边",
		"issue",
		"ticket",
	]),
	comment: Object.freeze(["评论", "留痕", "更正评论", "删评论", "评论窗口", "comment"]),
	frontier: Object.freeze(["前沿", "就绪票", "待认领", "阻塞链", "frontier"]),
	pull: Object.freeze(["PR", "合入单", "代码评审单", "pull request"]),
	build: Object.freeze([
		"构建",
		"流水线",
		"构建日志",
		"触发构建",
		"质量报告",
		"测试报告",
		"build",
		"pipeline",
		"job",
		"buildspec",
		"trigger",
		"problems",
		"tests",
	]),
	plan: Object.freeze(["迭代", "排期", "项目", "工时", "审计流水", "iteration", "worklog"]),
	meta: Object.freeze(["字段池", "查询语法", "自检", "link spec", "schema"]),
	attach: Object.freeze(["附件", "上传", "下载链接", "attachment", "upload"]),
	migrate: Object.freeze(["迁移", "搬工单", "复制工单", "迁移计划", "migrate"]),
	settings: Object.freeze([
		"分支保护",
		"保护分支",
		"分支设置",
		"必跑构建",
		"settings",
		"branch protection",
	]),
});

/**
 * 叶声明面的**唯一拼接口**：叶名 → 工具真名（键 ⊆ `tools` 因此在结构上成立）。
 * 抽屉侧对越界键判 `invalid-type` 并**整条清单拒收**，所以这里不给手写键留口子。
 */
function buildLeafKeywords(): Readonly<Record<string, readonly string[]>> {
	const entries = TOOL_SURFACE_LEAVES.map(
		(leaf) => [LEAF_TOOL_NAMES[leaf], LEAF_KEYWORDS[leaf]] as const
	);
	return Object.freeze(Object.fromEntries(entries));
}

/** 本扩展上架的清单（深冻结：桥侧按引用存，改动会静默污染队列）。 */
function buildOneDevManifest(): AppManifestInput {
	const manifest: AppManifestInput = {
		id: APP_ID,
		title: "OneDev 研发协作",
		group: APP_GROUP,
		summary: SUMMARY,
		// 名单只从真相源取：本仓**不**在这里重复枚举工具名（新工具自动进抽屉）。
		tools: [...EXPECTED_ONEDEV_TOOLS],
		// 入口词**六词**定稿（顺序即定稿；`onedev` 同时是「⊇自己」的 id 词）。
		// 刻意写成字面量数组：`lint:surface` 的词面闭合腿只从清单里读字面量（spread 取不出词）。
		keywords: ["onedev", "工单", "子母工单", "wayfinder", "施工闭环", "工程留痕"],
		// 叶级词表：10 叶各一条（键 = 工具真名，取自 `tool-surface-map.ts` 的叶 → 工具事实源）。
		leafKeywords: buildLeafKeywords(),
		skills: [
			{
				name: SKILL_NAME,
				path: SKILL_PATH,
				// 措辞含「工程留痕」是**真锚点**而非凑数：该 skill 正文（skills/pi-onedev/SKILL.md:3、:23）
				// 本来就覆盖留痕纪律，P3 词面闭合腿要求 App keywords 每个词在本 App 自面有落点（#212）。
				summary: "OneDev 工程记忆中枢：工具速查、施工闭环纪律、工程留痕与深水区索引",
			},
		],
		mustReadRules: ONEDEV_PROTOCOL_SECTION,
		guardPolicy: "block_once",
		schemaVersion: BRIDGE_VERSION,
	};
	return Object.freeze(manifest);
}

/** 可承载桥的宿主（`globalThis` 或测试注入的等价对象）。 */
type DrawerHost = { [key: symbol]: unknown; __piAppDrawer?: unknown };

/** 抽屉入队结果（本扩展不消费它，只把它当一个**有名有姓**的返回值，不落 `unknown`）。 */
interface RegisterOutcome {
	readonly status?: "queued" | "delivered";
	readonly deliveries?: number;
}

/** 桥的形状里**本扩展真会用到**的成员（其余字段一概不看，属抽屉内部状态）。 */
interface DrawerBridge {
	registerApp(input: AppManifestInput, context?: { sourcePlugin?: string }): RegisterOutcome;
	/** 旧桥可能没有它：缺省按「未认领」处理——终检必须给出结论，不许默认通过。 */
	isClaimed?: () => boolean;
}

/** 终检失败的三种判据标签（测试与诊断按 `code` 断言，不匹配自然语言）。 */
type DrawerProblemCode = "bridge-absent" | "register-failed" | "drawer-unclaimed";

/** 一次上架尝试的结果：`problem` 为空 ⇔ 已入队且已被认领。 */
export interface DrawerAttempt {
	/** 本次调用**新**入队的（幂等：同一座桥第二次为 false）。 */
	readonly registered: boolean;
	/** 抽屉是否已认领队列（`bridge.isClaimed()`）。 */
	readonly claimed: boolean;
	readonly problem: { readonly code: DrawerProblemCode; readonly message: string } | null;
}

function hostOf(host?: DrawerHost): DrawerHost {
	// SAFETY: globalThis 本就可被任意 symbol 键索引，TS 没有「动态键宿主」类型；这里只做
	// 一次收窄，真实性由 readBridge 的逐个成员形状校验兜住（不校验的字段一概不读）。
	return host ?? (globalThis as unknown as DrawerHost);
}

/**
 * 读桥：符号与别名任一在场即可，且**必须是自带 `registerApp` 的对象**。
 * 形状不符（版本不兼容 / 别的库占了这个名字）⇒ 视为缺席，由终检报错，绝不半信半疑地用。
 */
function readBridge(host?: DrawerHost): { bridge: DrawerBridge; key: object } | null {
	const scope = hostOf(host);
	const candidate = scope[BRIDGE_SYMBOL] ?? scope[BRIDGE_ALIAS];
	if (typeof candidate !== "object" || candidate === null) return null;
	const shaped = candidate as { registerApp?: unknown; isClaimed?: unknown };
	if (typeof shaped.registerApp !== "function") return null;
	if (shaped.isClaimed !== undefined && typeof shaped.isClaimed !== "function") return null;
	return { bridge: shaped as DrawerBridge, key: candidate };
}

/** 已入队过的桥对象（弱引用：桥被换掉不阻挡回收）。 */
const queuedInto = new WeakSet<object>();

function claimedOf(bridge: DrawerBridge): boolean {
	if (bridge.isClaimed === undefined) return false;
	try {
		return bridge.isClaimed() === true;
	} catch {
		// 认领探针自己坏了只说明"不知道"，按未认领处理（fail-closed：终检必须点名）。
		return false;
	}
}

function describe(code: DrawerProblemCode, detail?: string): string {
	const tools = String(EXPECTED_ONEDEV_TOOLS.length);
	if (code === "bridge-absent") {
		return `未发现 pi-app-drawer 桥（globalThis[Symbol.for("${BRIDGE_KEY}")]）：${tools} 个 onedev_* 工具与《OneDev 施工闭环宪法》都经抽屉上架，请安装并启用 pi-app-drawer`;
	}
	if (code === "register-failed") {
		return `抽屉拒收 onedev 清单：${detail ?? "原因未知"}（清单本身或桥版本不匹配）`;
	}
	return "onedev App 已入队但抽屉未认领（isClaimed() 为假）：请确认 pi-app-drawer 已加载；按决策 2 不退回系统提示词注入";
}

/**
 * 上架并终检（唯一入口）。双相（`register` / `session_start`）都调它：
 *  - 幂等：同一座桥只调一次 `registerApp`；
 *  - 抛错不外泄：抽屉拒收是**我们的**清单问题，转成 `problem` 交给宿主通知面；
 *  - 返回值只描述**本次**观察到的状态，不做任何副作用之外的推断。
 */
export function ensureAppRegistered(host?: DrawerHost): DrawerAttempt {
	const found = readBridge(host);
	if (found === null) {
		return {
			registered: false,
			claimed: false,
			problem: { code: "bridge-absent", message: describe("bridge-absent") },
		};
	}
	const { bridge, key } = found;
	let registered = false;
	if (!queuedInto.has(key)) {
		try {
			bridge.registerApp(buildOneDevManifest(), { sourcePlugin: APP_ID });
			queuedInto.add(key);
			registered = true;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return {
				registered: false,
				claimed: claimedOf(bridge),
				problem: { code: "register-failed", message: describe("register-failed", detail) },
			};
		}
	}
	const claimed = claimedOf(bridge);
	return {
		registered,
		claimed,
		problem: claimed ? null : { code: "drawer-unclaimed", message: describe("drawer-unclaimed") },
	};
}
