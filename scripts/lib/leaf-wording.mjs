/**
 * 叶级词面谓词 P4（pi-onedev#220）——`lint:surface` 的第四把尺子，同时被
 * `test/guards/leaf-wording.guard.test.ts` 直接调用（Teeth Control 的变异靶面）。
 *
 * ---------------------------------------------------------------------------
 * 判据仓内自持，零外部检出依赖
 * ---------------------------------------------------------------------------
 * 公开仓要在 GitHub Actions 上独立跑全门禁，判据不能依赖任何未开源仓库的检出或词表。
 * 规则形态对齐 pi-workflow-simulator `scripts/lint-surface.mjs` 的 `wording()`：
 *   ① App `keywords`：非空、≥1 中文词、≥1 纯 ASCII 词、无重复/空白、不得等于任一工具名；
 *   ② `leafKeywords`：键集 == 注册工具名（双向）；每叶词表非空、双语齐全、无重复/空白、
 *      不得含工具名；
 *   ③ 叶描述：每个工具要有非空描述，且首个句号前的首句须含汉字（中文起句面）。
 *
 * 输入全是**生产字节**：
 *   - `manifest`：`dist/index.js` 的 `register(api)` 真跑一遍、经桥截获的清单（含 9 叶
 *     `leafKeywords`）——与运行时上架的是同一份对象，不是从源码文本猜的；
 *   - `toolNames` / `leafSummaries`：同一次 `register` 里 `api.registerTool` 收到的定义。
 *
 * 退出语义由调用方决定：`problems` 为空 ⇔ P4 绿（本文件不 print、不 exit）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** 桥接符号（与 `pi-app-drawer` 的 `types.ts` 同源：`Symbol.for` 让双方共享同一实例）。 */
const BRIDGE_SYMBOL = Symbol.for("pi-app-drawer.v1");
const BRIDGE_ALIAS = "__piAppDrawer";
const HAN = /\p{Script=Han}/u;
const ASCII_ONLY = /^[\x20-\x7e]+$/;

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

/** 一组入口词的卫生判据：空白、重复、与工具名相撞。 */
function wordListProblems(label, words, toolNames) {
	const problems = [];
	const seen = new Set();
	for (const raw of words) {
		const word = String(raw);
		if (word.trim() === "" || word.trim() !== word) {
			problems.push(`keywords/blank ${label}：「${word}」为空或含首尾空白。`);
		}
		if (seen.has(word)) {
			problems.push(`keywords/duplicate ${label}：「${word}」重复。`);
		}
		seen.add(word);
		for (const name of toolNames) {
			if (word.toLowerCase() === name.toLowerCase()) {
				problems.push(`keywords/tool-name ${label}：入口词 ${word} == 工具名 ${name}`);
			}
		}
	}
	return problems;
}

/**
 * P4 本体（纯函数：只吃入参，零 IO）。
 */
export function judgeWording({ manifest, toolNames, leafSummaries }) {
	const problems = [];
	const add = (code, message) => problems.push(`${code} ${message}`);
	const appId = String(manifest?.id ?? "");
	const declared = Array.isArray(manifest?.tools) ? manifest.tools.map(String) : [];
	const names = [...new Set([...declared, ...toolNames.map(String)])];

	const keywords = manifest?.keywords;
	if (!Array.isArray(keywords) || keywords.length === 0) {
		add("app/keywords-empty", `App ${appId} 的 keywords 为空：App 检索面缺席。`);
	} else {
		const list = keywords.map(String);
		if (!list.some((word) => HAN.test(word))) {
			add("app/keywords-no-han", `App ${appId} 的 keywords 缺中文入口词。`);
		}
		if (!list.some((word) => ASCII_ONLY.test(word))) {
			add("app/keywords-no-ascii", `App ${appId} 的 keywords 缺纯 ASCII 入口词。`);
		}
		problems.push(...wordListProblems(`App ${appId} keywords`, list, names));
	}

	const leaves = manifest?.leafKeywords;
	if (leaves === null || typeof leaves !== "object" || Array.isArray(leaves)) {
		add("leafKeywords/missing", `${appId} 无叶级 leafKeywords 声明：叶检索面缺席。`);
	} else {
		const leafNames = Object.keys(leaves);
		for (const name of names) {
			if (!leafNames.includes(name)) {
				add("leafKeywords/missing", `工具 ${name} 没有 leafKeywords 槽：该叶检索不到。`);
			}
		}
		for (const name of leafNames) {
			if (!names.includes(name)) {
				add("leafKeywords/ghost", `声明了 ${name} 却不在工具里：抽屉会整条清单拒收。`);
			}
			const words = leaves[name];
			if (!Array.isArray(words) || words.length === 0) {
				add("leafKeywords/empty", `叶 ${name} 的 leafKeywords 为空。`);
				continue;
			}
			const list = words.map(String);
			if (!list.some((word) => HAN.test(word))) {
				add("leaf/keywords-no-han", `叶 ${name} 缺中文入口词。`);
			}
			if (!list.some((word) => ASCII_ONLY.test(word))) {
				add("leaf/keywords-no-ascii", `叶 ${name} 缺纯 ASCII 入口词。`);
			}
			problems.push(...wordListProblems(`叶 ${name} leafKeywords`, list, names));
		}
	}

	for (const name of names) {
		const description = leafSummaries?.[name];
		if (typeof description !== "string" || description === "") {
			add("leaf/unscented", `工具 ${name} 没有可取到的描述：词面无从判定，缺席不算过。`);
			continue;
		}
		const end = description.indexOf("。");
		if (end === -1) {
			add("leaf/lead-clause", `工具 ${name} 的描述缺以中文句号收尾的首句。`);
		} else if (!HAN.test(description.slice(0, end))) {
			add("leaf/lead-clause", `工具 ${name} 的首句不含汉字。`);
		}
	}
	return problems;
}

/** P4 的输入层失败（缺构建产物）：与「判据红」分开，调用方按 exit 2 处理。 */
export class WordingInputError extends Error {}

/**
 * P4 分组（`lint:surface` 的第四谓词）：把「取生产字节 + 仓内判据」串成一条。
 */
export async function wordingGroup({ root }) {
	const distEntry = join(root, "dist", "index.js");
	if (!existsSync(distEntry)) {
		throw new WordingInputError(`缺少 ${distEntry}（P4 判注册面生产字节：先跑 npm run build）`);
	}
	const { manifest, leafSummaries, toolNames } = await captureRegistration(root);
	const leafNames = Object.keys(manifest?.leafKeywords ?? {});
	return {
		id: "P4",
		title: "叶级词面（叶 leafKeywords 齐全 + 双语词面 + 描述首句 + 工具名不入词面）",
		problems: judgeWording({ manifest, toolNames, leafSummaries }),
		detail: wordingDetail({ leafNames, toolCount: toolNames.length }),
	};
}

/** 一行读数（P4 detail / 守卫日志共用同一形状）。 */
function wordingDetail({ leafNames, toolCount }) {
	return `叶 ${leafNames.length} 个 / 工具 ${toolCount} 个 / 判据 仓内自持（scripts/lib/leaf-wording.mjs）`;
}
