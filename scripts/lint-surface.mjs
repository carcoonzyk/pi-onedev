#!/usr/bin/env node
/**
 * `lint:surface` —— 工具面**尺子腿**（pi-onedev#212）。
 *
 * 判据来源（票面纪律：不得自创文案，逐条可回溯）：
 *   - `pi-onedev#203` resolution 13549 §1–§3：本仓只判**仓内自面** —— `⊇ 自己`（工具 / action
 *     枚举 + 本 App `keywords` 闭包）；`⊅ 别的 App`、入口词撞车、跨 App top-1 翻转**归抽屉门禁**。
 *   - `infra#58` 定稿三谓词：同运行上下文 / 同失败语义 / 词面闭合（`⊇自己` 且 `⊅别人`）。
 *   - `pi-onedev#209` resolution 13561：action 枚举派生源 = golden；叶归属 = `src/tool-surface-map.ts`；
 *     举证 = **生成模板 + 键集守卫**（模板由 map 生成，键集天然齐；人只填语义三列）。
 *   - `pi-onedev#204` resolution 13558 §3：24 槽 × 8 叶的算术（10/4/1/1/1/4/2/1）。
 *
 * ---------------------------------------------------------------------------
 * 机器守什么、人不守什么（`#209` §3 的同一纪律）
 * ---------------------------------------------------------------------------
 * **机器**守三件结构性事实（本文件 P1–P3，全部纯函数、可离线、零网络；P4 叶级词面见
 * `runWording`：输入是构建产物 + 抽屉判据，判据本体仍只有抽屉那一份）：
 *   P1 `枚举交叉校验`：golden 派生的槽全集 ⇄ map 的 `{槽 → 叶}` 判决，双向对账 + 分叶配额。
 *      （判据本体仍是 `slotCensus`/`censusOk` —— 本文件只**消费**，不复制。）
 *   P2 `举证键集`：举证表每槽恰一行（不多不少不重）、叶与 map 一致、机器列不漂移、**每格非空**。
 *   P3 `词面闭合`：App `keywords` 每个词必须在仓内自面有锚点（`⊅别人` 在仓内可判的那一半）、
 *      App 能被自己的 id 叫到（`⊇自己` App 级）、8 叶工具名 = `onedev_<叶>`（叶级可直呼、禁 alias）。
 * **人**（reviewer）判语义三列填得对不对 —— 机器只查"填了没有"，**填错不判红**（`#203` §2）。
 *
 * 三类变异各自红（DoD 原文，读数见 `test/guards/surface-lint.guard.test.ts`）：删槽（map 变）
 * ⇒ P1 红（`ghost` 点名被删的槽）；删举证行 ⇒ P2 红（`缺少举证行 <slot>`）；破词面闭包
 * （加悬空词 / 去掉自己的 id 词 / 叶名漂移）⇒ P3 红。
 *
 * 检查表配自己的 golden（`test/support/tool-surface-evidence.json`）：模板由 map **生成**（键集天然齐、天然无重名），唯一写入口是 `npm run gen:evidence`
 * （= 本文件 `--write`）。人只填语义三列，**禁手工重锚键集/机器列**（`#209` §3 + `#111` 纪律）。
 * 本文件的 `--write` 与判据**同一处实现**的理由：写集只批了这一个新脚本；写盘点仍只有一处
 * `writeFileSync`，且默认模式（gate 腿）**绝不写盘** —— 那一条由守卫逐字节断言。
 *
 * 退出码：0 = GREEN ｜ 1 = HAS RED（判据红）｜ 2 = 输入/前置拒绝（缺表、golden 坏、脏树）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LEAF_TOOL_NAMES, SLOT_TO_LEAF, censusOk, slotCensus } from "../src/tool-surface-map.ts";
import { goldenSlotIds } from "../test/support/tool-surface-census.ts";
import { gitDirtyPaths } from "./gen-tool-surface-golden.mjs";
import { drawerCandidatesHint, loadDrawerScent, locateDrawer } from "./lib/drawer-judge.mjs";
import { captureRegistration, judgeWording, wordingDetail } from "./lib/leaf-wording.mjs";

/** 本仓根（`--root` 只换"被检查的树"，不换本文件位置）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 事实快照（`#209` §1：action 枚举的唯一派生源；写入口 = `npm run gen:golden`）。 */
export const GOLDEN_REL = "test/support/tool-surface-golden.json";
/** 检查表（举证表）：本票新增的 golden，写入口 = `npm run gen:evidence`。 */
export const EVIDENCE_REL = "test/support/tool-surface-evidence.json";
/** App 声明面（`keywords` 的唯一事实源；叶级 `leafKeywords` 待 `#215` 落地）。 */
const DRAWER_REL = "src/app-drawer.ts";
const BIOME_REL = "node_modules/@biomejs/biome/bin/biome";
const BIOME_CONFIG_REL = "biome.json";
/** 生成器入口（写进 golden 的 `generatedBy`，人可照抄）。 */
export const WRITER_CMD = "npm run gen:evidence";

/** 人填的三列（机器只查非空；语义对不对归 reviewer）。 */
export const SEMANTIC_COLUMNS = ["sameRunContext", "sameFailureSemantics", "lexicalClosure"];

/**
 * 本票**不判**但也不许忘掉的两条（`#203` §1 的上界式 declared 集合 / 叶子可执行）：
 * 今天仓内没有事实可判（8 叶注册面尚未落地），判据等到 `#213`/`#214`/`#215` 施工后再接。
 * 写在输出里而不是删掉判据 —— "暂时判不了"与"不需要判"是两件事。
 */
const DEFERRED_PREDICATES = [
	"叶子可执行（8 叶注册面未落地：#213/#214）",
	"上界式 declared 集合 + 意图矩阵（跨轮样本，归抽屉/父图探针：#203 §1 已划出本仓）",
];

/** 输入层失败（缺文件 / golden 形状坏了 / 脏树）：与"判据红"分开，退出码 2。 */
class LintInputError extends Error {}

/** 槽 id → `[工具名, action|null]`（`onedev_ready` 无 action 开关 ⇒ action = null）。 */
export function splitSlot(slot) {
	const at = slot.indexOf(".");
	if (at < 0) return [slot, null];
	return [slot.slice(0, at), slot.slice(at + 1)];
}

/** 读 golden 并派生槽全集（派生器不复制，复用 `test/support/tool-surface-census.ts`）。 */
export function readDerivedSlots(root = REPO_ROOT) {
	const file = path.join(root, GOLDEN_REL);
	if (!existsSync(file))
		throw new LintInputError(`缺少 ${GOLDEN_REL}（先跑 \`npm run gen:golden\`）`);
	let golden;
	try {
		golden = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		throw new LintInputError(`${GOLDEN_REL} 不是合法 JSON：${e instanceof Error ? e.message : e}`);
	}
	return goldenSlotIds(golden);
}

/** 读检查表（形状坏了就抛 —— 不"空表恒绿"）。 */
export function readEvidence(root = REPO_ROOT) {
	const file = path.join(root, EVIDENCE_REL);
	if (!existsSync(file))
		throw new LintInputError(`缺少 ${EVIDENCE_REL}（先跑 \`${WRITER_CMD}\` 生成模板）`);
	let doc;
	try {
		doc = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		throw new LintInputError(
			`${EVIDENCE_REL} 不是合法 JSON：${e instanceof Error ? e.message : e}`
		);
	}
	if (doc === null || typeof doc !== "object" || !Array.isArray(doc.rows))
		throw new LintInputError(`${EVIDENCE_REL} 的 rows 不是数组（凭据形状坏了）`);
	return doc;
}

// ── App 声明面的机械读取（TS AST，不做文本 grep：`#45`/`#46` 打回过的形态）

/** `const X = "字面量"` 表（把 `id: APP_ID` / `name: SKILL_NAME` 这类标识符解析成词）。 */
function moduleConstStrings(ts, sf) {
	const out = new Map();
	for (const st of sf.statements) {
		if (!ts.isVariableStatement(st)) continue;
		for (const decl of st.declarationList.declarations) {
			if (!ts.isIdentifier(decl.name)) continue;
			const init = decl.initializer;
			if (init !== undefined && ts.isStringLiteral(init)) out.set(decl.name.text, init.text);
		}
	}
	return out;
}

/**
 * 摊平一个对象的字面量字符串。**只认能确定取值的形态**（字符串字面量 / 字符串数组 /
 * 嵌套对象 / 可解析的标识符）；其余（模板表达式、调用、spread）一律跳过 —— "解析不出 ⇒
 * 不进词库"比"猜一个 undefined 进词库"安全。
 */
function literalStrings(ts, node, consts, out) {
	if (ts.isStringLiteral(node)) {
		out.push(node.text);
		return;
	}
	if (ts.isArrayLiteralExpression(node)) {
		for (const el of node.elements) literalStrings(ts, el, consts, out);
		return;
	}
	if (ts.isObjectLiteralExpression(node)) {
		for (const p of node.properties) {
			if (ts.isPropertyAssignment(p)) literalStrings(ts, p.initializer, consts, out);
		}
		return;
	}
	if (ts.isIdentifier(node)) {
		const v = consts.get(node.text);
		if (v !== undefined) out.push(v);
	}
}

/**
 * 读 App 声明面：`keywords`（唯一事实源）+ 锚点词库（App 声明里除 keywords 之外的字符串）。
 * fail-closed：找不到 `keywords` 属性、或它不是一个纯字符串字面量数组 ⇒ 抛（判红，不静默）。
 */
export function readDrawerSurface(root = REPO_ROOT) {
	const ts = createRequire(import.meta.url)("typescript");
	const file = path.join(root, DRAWER_REL);
	if (!existsSync(file)) throw new LintInputError(`缺少 ${DRAWER_REL}`);
	const sf = ts.createSourceFile(
		DRAWER_REL,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	const consts = moduleConstStrings(ts, sf);
	/** 带 `keywords` 属性的对象字面量 = 上架清单本体（结构变了就点红，不猜位置）。 */
	const manifests = [];
	const visit = (node) => {
		if (ts.isObjectLiteralExpression(node)) {
			const has = node.properties.some(
				(p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "keywords"
			);
			if (has) manifests.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	if (manifests.length !== 1)
		throw new LintInputError(
			`${DRAWER_REL} 里带 keywords 的清单对象有 ${manifests.length} 个（应为 1）`
		);
	const manifest = manifests[0];
	let keywords = null;
	const anchors = [];
	const textProps = new Set(["id", "title", "group", "summary", "skills"]);
	for (const p of manifest.properties) {
		if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
		const key = p.name.text;
		if (key === "keywords") {
			if (!ts.isArrayLiteralExpression(p.initializer))
				throw new LintInputError("keywords 不是数组字面量（词面形状变了 ⇒ 先改本判据）");
			const words = [];
			literalStrings(ts, p.initializer, consts, words);
			keywords = words;
			continue;
		}
		// 锚点只收**词面性**字段（id/title/group/summary/skills）；控制字段（guardPolicy、
		// schemaVersion）不是词，收进来会让「block」之类凭空有锚点。
		if (textProps.has(key)) literalStrings(ts, p.initializer, consts, anchors);
	}
	if (keywords === null || keywords.length === 0)
		throw new LintInputError(`${DRAWER_REL} 的 keywords 为空（防空集恒真）`);
	const idProp = manifest.properties.find(
		(p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "id"
	);
	const idWords = [];
	if (idProp !== undefined) literalStrings(ts, idProp.initializer, consts, idWords);
	return { keywords, anchors, appId: idWords[0] ?? null };
}

// ── P1 枚举交叉校验（判据本体在 map，本函数只把 census 翻成可读问题）
export function censusVerdict(slots) {
	const census = slotCensus(slots);
	if (censusOk(census))
		return { problems: [], detail: `${census.derivedCount} 槽 / ${census.mappedCount} 行，缺口 0` };
	const problems = [];
	for (const s of census.unmapped) problems.push(`未归位槽 ${s}（golden 有、map 没有）`);
	for (const s of census.ghost)
		problems.push(`幽灵槽 ${s}（map 有、golden 没有：golden 侧少了它或 action 改名漂了）`);
	for (const l of census.orphanLeaves) problems.push(`孤儿叶 ${l}（有叶无槽）`);
	for (const s of census.duplicated)
		problems.push(`重复派生槽 ${s}（golden 里同一 action 写了两遍）`);
	for (const q of census.quotaViolations) problems.push(`分叶配额不符 ${q}`);
	return {
		problems,
		detail: `${census.derivedCount} 槽 / ${census.mappedCount} 行，缺口 ${problems.length}`,
	};
}

// ── P2 举证键集守卫（不多不少不重、叶一致、机器列不漂移、每格非空）
export function evidenceVerdict({ slots, rows, leafOf }) {
	if (!Array.isArray(rows)) return ["举证表不是数组（形状坏了 ⇒ 判红，不静默当空表）"];
	const problems = [];
	const slotSet = new Set(slots);
	const seen = new Map();
	for (const [i, row] of rows.entries()) {
		const at = `rows[${i}]`;
		if (row === null || typeof row !== "object" || Array.isArray(row)) {
			problems.push(`${at} 不是对象`);
			continue;
		}
		const slot = row.slot;
		if (typeof slot !== "string" || slot.length === 0) {
			problems.push(`${at} 缺少 slot`);
			continue;
		}
		if (!slotSet.has(slot)) problems.push(`幽灵举证行 ${slot}（不是 golden 派生的槽）`);
		if (seen.has(slot)) problems.push(`重复举证行 ${slot}（首次出现在 rows[${seen.get(slot)}]）`);
		else seen.set(slot, i);
		const leaf = leafOf(slot);
		if (leaf === undefined) problems.push(`举证行 ${slot} 在 map 里没有叶归属`);
		else if (row.leaf !== leaf)
			problems.push(`举证行 ${slot} 叶不一致：表=${row.leaf} map=${leaf}`);
		const [tool, action] = splitSlot(slot);
		if (row.tool !== tool) problems.push(`举证行 ${slot} tool 列漂移：表=${row.tool} 派生=${tool}`);
		if ((row.action ?? null) !== action)
			problems.push(`举证行 ${slot} action 列漂移：表=${row.action} 派生=${action}`);
		for (const col of SEMANTIC_COLUMNS) {
			const v = row[col];
			if (typeof v !== "string" || v.trim().length === 0)
				problems.push(`举证行 ${slot} 语义格 ${col} 为空（人必须填：机器不代填、也不判对错）`);
		}
	}
	const missing = slots.filter((s) => !seen.has(s));
	for (const s of missing) problems.push(`缺少举证行 ${s}（键集守卫：删一行即红）`);
	return problems;
}

// ── P3 词面闭合（`⊇自己` 两尺度：App 级 id 词 + 叶级可直呼；`⊅别人`：每词须有仓内锚点）
export function lexiconVerdict(input) {
	const { appId, keywords, anchors, leafNames, leafToolNames, actionTerms } = input;
	if (!Array.isArray(keywords) || keywords.length === 0)
		return ["App keywords 不是非空数组（词面缺失 ⇒ 判红，防空集恒真）"];
	const problems = [];
	const norm = (s) => (typeof s === "string" ? s.trim().toLowerCase() : "");
	const words = keywords.map(norm);
	if (words.some((w) => w.length === 0)) problems.push("App keywords 里有空词 / 纯空白词");
	const dupes = words.filter((w, i) => w.length > 0 && words.indexOf(w) !== i);
	for (const d of new Set(dupes))
		problems.push(`App keywords 重复词「${d}」（同一入口词只许一次）`);
	if (appId === null) problems.push("App 清单里找不到 id 词（声明面坏了）");
	else if (!words.includes(norm(appId)))
		problems.push(`App keywords 缺自己的 id 词「${appId}」（⊇自己 破损：App 无法被自己叫到）`);
	// `⊅ 别人` 的仓内可判面：锚点必须来自本仓自面（App 声明 / 叶名 / 叶工具名 / action 枚举）。
	const pool = [...anchors, ...leafNames, ...Object.values(leafToolNames), ...actionTerms].map(
		norm
	);
	for (const w of words) {
		if (w.length === 0) continue;
		if (!pool.some((t) => t.length > 0 && t.includes(w)))
			problems.push(
				`悬空词面「${w}」：仓内自面里没有锚点（App 声明 / 叶名 / 叶工具名 / action 枚举）`
			);
	}
	// 叶级 `⊇自己`：叶名即可直呼的工具名（硬切、不留 alias），且叶子词面互不吞。
	for (const leaf of leafNames) {
		const tool = leafToolNames[leaf];
		if (tool !== `onedev_${leaf}`)
			problems.push(`叶 ${leaf} 的工具名 ${tool} 与叶名不闭合（须 = onedev_${leaf}）`);
	}
	const tools = leafNames.map((l) => norm(leafToolNames[l])).filter((t) => t.length > 0);
	for (const a of tools) {
		for (const b of tools) {
			if (a !== b && b.startsWith(a))
				problems.push(`叶工具名互相吞并：${a} 是 ${b} 的前缀（入口词撞车，仓库内先判红）`);
		}
	}
	return problems;
}

/** 一次全量判定（P1–P3 三谓词 + 计数 + 挂账）。纯函数除读盘外无副作用；P4 见 `runWording`。 */
export function runLint(options = {}) {
	const root = options.root ?? REPO_ROOT;
	const slots = readDerivedSlots(root);
	const rows = readEvidence(root).rows;
	const drawer = readDrawerSurface(root);
	const leafOf = options.leafOf ?? ((slot) => SLOT_TO_LEAF[slot]);
	const leafNames = Object.keys(LEAF_TOOL_NAMES);
	const leafToolNames = Object.fromEntries(leafNames.map((l) => [l, LEAF_TOOL_NAMES[l]]));
	const actionTerms = slots.map((s) => splitSlot(s)[1]).filter((a) => a !== null);
	const census = censusVerdict(slots);
	const groups = [
		{ id: "P1", title: "枚举交叉校验（golden 槽全集 ⇄ map 判决）", ...census },
		{
			id: "P2",
			title: "举证键集（一槽一行、不多不少不重、每格非空）",
			problems: evidenceVerdict({ slots, rows, leafOf }),
			detail: `行 ${rows.length}/${slots.length}`,
		},
		{
			id: "P3",
			title: "词面闭合（⊇自己 / ⊅别人 的仓内可判面）",
			problems: lexiconVerdict({
				appId: drawer.appId,
				keywords: drawer.keywords,
				anchors: drawer.anchors,
				leafNames,
				leafToolNames,
				actionTerms,
			}),
			detail: `keyword ${drawer.keywords.length} 枚 / 叶 ${leafNames.length} 个`,
		},
	];
	const ok = groups.every((g) => g.problems.length === 0);
	return { ok, groups, counts: { slots: slots.length, rows: rows.length } };
}

/**
 * P4 叶级词面（pi-onedev#220）：与 P1–P3 分开的理由是**输入不同**——前三条读仓内文本，
 * P4 读的是**运行时的生产字节**（`dist/index.js` 的 `register(api)` 真跑一遍截获的清单与
 * 工具描述）再加上抽屉的 `scentOf`（R1–R4，本仓不复制词表）。故它是 `async` 且需要
 * 构建产物与抽屉检出齐备；两者缺一件 ⇒ `LintInputError`（exit 2），不做「缺了就跳过」。
 */
export async function runWording(options = {}) {
	const root = options.root ?? REPO_ROOT;
	const distEntry = path.join(root, "dist", "index.js");
	if (!existsSync(distEntry))
		throw new LintInputError(`缺少 ${distEntry}（P4 判注册面生产字节：先跑 npm run build）`);
	const drawerRoot = locateDrawer(root, options.drawer);
	if (drawerRoot === undefined)
		throw new LintInputError(
			`找不到 pi-app-drawer 检出（R1–R4 的词表只住在抽屉，本仓不复制）。候选：${drawerCandidatesHint(root)}`
		);
	const { manifest, leafSummaries, toolNames } = await captureRegistration(root);
	const { module, path: scentPath } = await loadDrawerScent(drawerRoot);
	const leafNames = Object.keys(manifest.leafKeywords ?? {});
	return {
		id: "P4",
		title: "叶级词面（8 叶 leafKeywords 齐全 + R1–R4 + 工具名不入词面）",
		problems: judgeWording({ manifest, toolNames, leafSummaries, scent: module }),
		detail: wordingDetail({
			leafNames,
			verbCount: module.SCENT_VERBS.length,
			drawerPath: scentPath,
		}),
	};
}

// ── 检查表模板生成（唯一写入口；gate 腿绝不走这条路径）
/** 模板：机器列来自 map+golden，语义三列按槽位保留旧值（缺则空串，等人填）。 */
export function evidenceTemplate({ slots, leafOf, previousRows = [] }) {
	const prev = new Map(
		previousRows
			.filter((r) => r !== null && typeof r === "object" && typeof r.slot === "string")
			.map((r) => [r.slot, r])
	);
	const rows = slots.map((slot) => {
		const [tool, action] = splitSlot(slot);
		const old = prev.get(slot) ?? {};
		const row = { slot, leaf: leafOf(slot) ?? null, tool, action };
		for (const col of SEMANTIC_COLUMNS) {
			row[col] = typeof old[col] === "string" ? old[col] : "";
		}
		return row;
	});
	return {
		schemaVersion: 1,
		generatedBy: WRITER_CMD,
		note: `机器列（slot/leaf/tool/action）只由 ${WRITER_CMD} 生成；人只填 ${SEMANTIC_COLUMNS.join(" / ")} 三列。判据见 scripts/lint-surface.mjs（pi-onedev#212）。`,
		rows,
	};
}

/** 序列化：`JSON.stringify` + biome（与仓内既有 golden 同一排版口径，保证幂等）。 */
export function renderEvidence(doc) {
	const raw = `${JSON.stringify(doc, null, "\t")}\n`;
	const bin = path.join(REPO_ROOT, BIOME_REL);
	if (!existsSync(bin))
		throw new LintInputError(`缺少 ${BIOME_REL}：检查表排版须与仓内其它 golden 同源`);
	const r = spawnSync(
		process.execPath,
		[
			bin,
			"format",
			`--stdin-file-path=${path.join(REPO_ROOT, EVIDENCE_REL)}`,
			`--config-path=${path.join(REPO_ROOT, BIOME_CONFIG_REL)}`,
		],
		{ input: raw, encoding: "utf8" }
	);
	if (r.status !== 0)
		throw new LintInputError(`biome format 失败（exit ${r.status}）：${(r.stderr ?? "").trim()}`);
	if (r.stdout.length === 0) throw new LintInputError("biome format 输出为空（fail-closed）");
	return r.stdout;
}

/** `--write`：脏树拒绝（除检查表自身），写盘前不校验语义（模板本就是待填的空格）。 */
export function writeEvidence(root = REPO_ROOT) {
	const dirty = gitDirtyPaths(root).filter((p) => p !== EVIDENCE_REL);
	if (dirty.length > 0)
		throw new LintInputError(
			`工作区有未提交改动：${dirty.join(", ")}（顺序：先提交源码 → 再重锚检查表 → 再提交检查表）`
		);
	const slots = readDerivedSlots(root);
	const target = path.join(root, EVIDENCE_REL);
	const previous = existsSync(target) ? (JSON.parse(readFileSync(target, "utf8")).rows ?? []) : [];
	const doc = evidenceTemplate({
		slots,
		leafOf: (slot) => SLOT_TO_LEAF[slot],
		previousRows: previous,
	});
	const text = renderEvidence(doc);
	const before = existsSync(target) ? readFileSync(target, "utf8") : null;
	writeFileSync(target, text);
	const empty = doc.rows.filter((r) => r[SEMANTIC_COLUMNS[0]] === "").length;
	return {
		rel: EVIDENCE_REL,
		changed: before !== text,
		rows: doc.rows.length,
		pending: empty,
	};
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
	const opts = { root: REPO_ROOT, write: false, help: false, drawer: undefined };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--write") opts.write = true;
		else if (a === "--help") opts.help = true;
		else if (a === "--root" || a === "--drawer") {
			const v = argv[i + 1];
			if (v === undefined) throw new LintInputError(`${a} 缺少取值`);
			if (a === "--root") opts.root = path.resolve(v);
			else opts.drawer = path.resolve(v);
			i += 1;
		} else throw new LintInputError(`未知参数 ${a}（--help 看用法）`);
	}
	return opts;
}

function report(verdict) {
	console.log("════════ lint:surface · pi-onedev#212/#220 · 仓内自面四谓词 ════════");
	for (const g of verdict.groups) {
		const mark = g.problems.length === 0 ? "✓" : "✗";
		console.log(`  ${mark} ${g.id} ${g.title} —— ${g.detail}`);
		for (const p of g.problems) console.log(`      - ${p}`);
	}
	console.log(`  挂账 ${DEFERRED_PREDICATES.length}：${DEFERRED_PREDICATES.join(" · ")}`);
	const red = verdict.groups.filter((g) => g.problems.length > 0);
	const counts = `${verdict.counts.slots} 槽 / ${verdict.counts.rows} 行举证`;
	if (red.length === 0) {
		console.log(
			`SURFACE: GREEN（${verdict.groups.length}/${verdict.groups.length} 谓词通过；${counts}）`
		);
		return 0;
	}
	console.error(
		`SURFACE: HAS RED（${red.length} 项判红：${red.map((g) => `${g.id} ${g.problems.length}`).join(" / ")}；${counts}）`
	);
	return 1;
}

async function main(argv) {
	const opts = parseArgs(argv);
	if (opts.help) {
		console.log(
			"用法：node scripts/lint-surface.mjs [--root <dir>] [--drawer <dir>] [--write|--help]"
		);
		console.log("  默认 = 判据（只读，gate 腿）；--write = 重锚检查表模板（唯一写入口）");
		return 0;
	}
	if (opts.write) {
		const res = writeEvidence(opts.root);
		console.log(
			`EVIDENCE: ${res.changed ? "WROTE" : "UNCHANGED"} ${res.rel}（${res.rows} 行，待填语义行 ${res.pending}）`
		);
		console.log("EVIDENCE: OK");
		return 0;
	}
	const verdict = runLint({ root: opts.root });
	// P4 是 async（要真跑 register + 载抽屉判据）：串在同一张判词表里，红绿/退出码口径不变。
	verdict.groups.push(await runWording({ root: opts.root, drawer: opts.drawer }));
	verdict.ok = verdict.groups.every((g) => g.problems.length === 0);
	return report(verdict);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (e) {
		if (e instanceof LintInputError) {
			console.error(`SURFACE: INPUT RED —— ${e.message}`);
			process.exitCode = 2;
		} else {
			console.error(`SURFACE: HAS RED —— ${e instanceof Error ? e.message : String(e)}`);
			process.exitCode = 1;
		}
	}
}
