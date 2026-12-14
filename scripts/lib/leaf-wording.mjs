/**
 * 叶级词面谓词 P4（pi-onedev#220）——`lint:surface` 的第四把尺子，同时被
 * `test/guards/leaf-wording.guard.test.ts` 直接调用（Teeth Control 的变异靶面）。
 *
 * ---------------------------------------------------------------------------
 * 判据归抽屉，本文件只「喂输入 / 收报文」
 * ---------------------------------------------------------------------------
 * R1–R4 的词表（`SCENT_VERBS`，现役 70）、阈值与黑名单只有一份：`pi-app-drawer/src/scent.ts`
 * 的 `scentOf`（框架侧唯一常量，`pi-app-drawer#45`）。**本文件里没有一条动作词/汉字阈值常量**
 * —— 连回显读数（`verbCount`）都是从抽屉模块现读的，不抄数字。
 *
 * 输入全是**生产字节**：
 *   - `manifest`：`dist/index.js` 的 `register(api)` 真跑一遍、经桥截获的清单（含 8 叶
 *     `leafKeywords`）——与运行时上架的是同一份对象，不是从源码文本猜的；
 *   - `toolNames` / `leafSummaries`：同一次 `register` 里 `api.registerTool` 收到的定义
 *     （R1/R2 的判定面就是**真实注册的工具描述首句**，缺席由本文件判红，不算过）。
 *
 * 判据形状（照 `pi-log-hub` 的 P1 同族实现，不另造）：
 *   ① 叶槽齐全：`tools` 每项都有 `leafKeywords` 槽（缺口判红）、不许多幽灵槽、不许空词表；
 *   ② App 级 `scentOf`（R1–R4）逐条原因转 problem；
 *   ③ 叶级 `scentOf`（R1–R4 **含叶级 R2 上界**）逐条原因转 problem；
 *   ④ **工具名不得进入口词**：App `keywords` × 叶 `leafKeywords` 的全体词逐一对全体工具名做
 *      **全域扫描**（不 break、不抽样），精确相等（大小写不敏感）即判红 —— 抽屉 `#44` 的口径。
 *
 * 退出语义由调用方决定：`problems` 为空 ⇔ P4 绿（本文件不 print、不 exit）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { drawerCandidatesHint, loadDrawerScent, locateDrawer } from "./drawer-judge.mjs";

/** 桥接符号（与 `pi-app-drawer` 的 `types.ts` 同源：`Symbol.for` 让双方共享同一实例）。 */
const BRIDGE_SYMBOL = Symbol.for("pi-app-drawer.v1");
const BRIDGE_ALIAS = "__piAppDrawer";

/** 一次 `register(api)` 的观察面：只建模本扩展真会调到的三个成员。 */
function probeApi() {
	const tools = [];
	const api = {
		on: () => () => undefined,
		registerTool: (definition) => {
			tools.push(definition);
		},
		registerCommand: () => undefined,
	};
	return { api, tools };
}

/**
 * 从**构建产物**的真 `register()` 截获清单与注册面（`#220`：生产字节，不读源码文本）。
 * 上架次数必须恰为 1 —— 0 次 = 桥没被用上（清单没递出去），≥2 次 = 双相幂等被破坏。
 */
async function captureRegistration(root) {
	const host = globalThis;
	const seen = [];
	const bridge = {
		version: 1,
		isClaimed: () => true,
		registerApp: (input) => {
			seen.push(input);
			return { status: "delivered", deliveries: 1 };
		},
	};
	const savedSymbol = host[BRIDGE_SYMBOL];
	const savedAlias = host[BRIDGE_ALIAS];
	host[BRIDGE_SYMBOL] = bridge;
	host[BRIDGE_ALIAS] = bridge;
	const { api, tools } = probeApi();
	try {
		const entry = await import(pathToFileURL(join(root, "dist", "index.js")).href);
		await entry.default(api);
	} finally {
		host[BRIDGE_SYMBOL] = savedSymbol;
		host[BRIDGE_ALIAS] = savedAlias;
	}
	if (seen.length !== 1) {
		throw new Error(`register() 上架次数 = ${seen.length}（应为 1）：双相幂等被破坏`);
	}
	return {
		manifest: seen[0],
		leafSummaries: Object.fromEntries(
			tools.map((tool) => [String(tool.name), String(tool.description ?? "")])
		),
		toolNames: tools.map((tool) => String(tool.name)),
	};
}

/**
 * P4 本体（纯函数：只吃入参 + 抽屉的 `scentOf`，零 IO）。
 * `scent` = 抽屉判据模块（只该用 `scent` / `scent.scentOf`，词表常量仅用于回显读数）。
 */
export function judgeWording({ manifest, toolNames, leafSummaries, scent }) {
	const problems = [];
	const add = (code, message) => problems.push(`${code} ${message}`);
	const appId = String(manifest?.id ?? "");
	const leaves = manifest?.leafKeywords ?? {};
	const leafNames = Object.keys(leaves);
	const declared = Array.isArray(manifest?.tools) ? manifest.tools.map(String) : [];
	const names = [...new Set([...declared, ...toolNames.map(String)])];

	if (leafNames.length === 0) {
		add("leafKeywords/missing", `${appId} 无叶级 leafKeywords 声明：叶检索面缺席。`);
	}
	for (const name of names) {
		if (!leafNames.includes(name)) {
			add("leafKeywords/missing", `工具 ${name} 没有 leafKeywords 槽：该叶永远检索不到。`);
		}
	}
	for (const name of leafNames) {
		if (!names.includes(name)) {
			add("leafKeywords/ghost", `声明了 ${name} 却不在工具里：抽屉会整条清单拒收。`);
		}
		if ((leaves[name] ?? []).length === 0) {
			add("leafKeywords/empty", `叶 ${name} 的 leafKeywords 为空。`);
		}
	}

	// R1–R4：App 级与叶级都交给抽屉，本文件只把原因翻成 problem。
	const appReport = scent.scentOf({
		id: appId,
		summary: String(manifest?.summary ?? ""),
		keywords: manifest?.keywords ?? [],
	});
	for (const reason of appReport.reasons)
		add(`app/${reason.code}`, `App ${appId}：${reason.message}`);

	for (const name of leafNames) {
		const summary = leafSummaries?.[name];
		const known = typeof summary === "string" && summary !== "";
		if (!known) {
			add("leaf/unscented", `叶 ${name} 没有可取到的工具描述：R1/R2 无法判定，缺席不算过。`);
		}
		const report = scent.scentOf({
			appId,
			leaf: name,
			leafKeywords: leaves[name] ?? [],
			...(known ? { summary } : {}),
		});
		for (const reason of report.reasons)
			add(`leaf/${reason.code}`, `叶 ${name}：${reason.message}`);
	}

	// 工具名归 `tools`（抽屉 #44）：全体入口词 × 全体工具名，全域扫描、不 break。
	const surfaces = [["App keywords", manifest?.keywords ?? []]];
	for (const name of leafNames) surfaces.push([`叶 ${name} leafKeywords`, leaves[name] ?? []]);
	for (const [label, words] of surfaces) {
		for (const word of words) {
			for (const name of names) {
				if (String(word).toLowerCase() === name.toLowerCase()) {
					add("keywords/tool-name", `${label}：入口词 ${word} == 工具名 ${name}`);
				}
			}
		}
	}
	return problems;
}

/** P4 的输入层失败（缺构建产物 / 缺抽屉检出）：与「判据红」分开，调用方按 exit 2 处理。 */
export class WordingInputError extends Error {}

/**
 * P4 分组（`lint:surface` 的第四谓词）：把「取生产字节 + 取抽屉判据 + 判」串成一条。
 * 与 P1–P3 分开的理由是**输入不同**——前三条读仓内文本，这里读的是运行时注册面
 * （`dist/index.js` 的 `register(api)` 真跑一遍截获的清单与工具描述），故是 async 且要求
 * 构建产物与抽屉检出齐备；缺一件 ⇒ `WordingInputError`（不静默跳过）。
 */
export async function wordingGroup({ root, drawer }) {
	const distEntry = join(root, "dist", "index.js");
	if (!existsSync(distEntry)) {
		throw new WordingInputError(`缺少 ${distEntry}（P4 判注册面生产字节：先跑 npm run build）`);
	}
	const drawerRoot = locateDrawer(root, drawer);
	if (drawerRoot === undefined) {
		throw new WordingInputError(
			`找不到 pi-app-drawer 检出（R1–R4 的词表只住在抽屉，本仓不复制）。候选：${drawerCandidatesHint(root)}`
		);
	}
	const { manifest, leafSummaries, toolNames } = await captureRegistration(root);
	const { module, path: scentPath } = await loadDrawerScent(drawerRoot);
	const leafNames = Object.keys(manifest.leafKeywords ?? {});
	return {
		id: "P4",
		title: "叶级词面（叶 leafKeywords 齐全 + R1–R4 + 工具名不入词面）",
		problems: judgeWording({ manifest, toolNames, leafSummaries, scent: module }),
		detail: wordingDetail({
			leafNames,
			verbCount: module.SCENT_VERBS.length,
			drawerPath: scentPath,
		}),
	};
}

/** 一行读数（P4 detail / 守卫日志共用同一形状；`verbCount` 现读抽屉，不写死数字）。 */
function wordingDetail({ leafNames, verbCount, drawerPath }) {
	return `叶 ${leafNames.length} 个 / 词表 ${verbCount} 词 / 判据 ${drawerPath}`;
}
