/**
 * 判据工具：4 个 `onedev_*` 工具的**注册面快照**（pi-onedev#45；reviewer F1/F2）。
 *
 * 头注口径（pi-onedev#46 F3 修正）：本条此前只承诺 6 字段且 `execute` 只采**形参个数**，
 * 于是「execute 实现体调包」（把 A 的实现换给 B，形参个数不变）零守卫（N3b 实测 gate=0，
 * biome-clean、oracle 判 IDENTICAL）。现每一工具额外记录 `executeDigest`：
 * **实现体源码指纹**（去注释 + 空白归一后取 sha256），调包 ⇒ 两处指纹互换 ⇒ 必红。
 * 指纹是 `Function.prototype.toString()` 的**运行时事实**，不是源码文本 grep。
 *
 * ---------------------------------------------------------------------------
 * 为什么现有守卫不够（reviewer 的变异矩阵实测）
 * ---------------------------------------------------------------------------
 * 全仓原有的工具面守卫只管三件事：name **集合**（两边都 `.sort()`，天然抹掉顺序）、
 * `label` 与 `execute` **存在且类型正确**（不判内容）。于是 M2 改 label / M4 改
 * description / M5 改 promptSnippet / M6 调换注册顺序 / M11 加 execute 形参 —— 全部
 * `gate.sh` exit 0。`description` / `promptSnippet` 在全仓**没有任何断言**。
 * `parameters` 更弱：不是"只比数不比对内容"，是**根本不比对**（M3b 改 schema 文案、
 * M3c 注入一个全新可选参数，均全绿）。schema 篡改只在**恰好触发 tsc 报错**时才被拦，
 * 那是编译器副作用，不可作为纪律依赖。
 *
 * ---------------------------------------------------------------------------
 * 本模块的契约
 * ---------------------------------------------------------------------------
 * 快照 = 每条**按注册顺序**（数组下标即注册序）的条目，每条 9 个字段：
 * `name` / `label` / `description` / `promptSnippet` / `parameters`（完整 JSON Schema）
 * / `executeArity`（execute 形参个数） / `executeDigest`（execute 实现体指纹）
 * / `exposure`（模型如何触达该工具，pi-onedev#200 起全 `deferred`）
 * / `outputSchema`（`structuredContent` 的声明，pi-app-drawer#20 决策 3A）。
 *
 * 后两个字段是**声明面**的一部分：它们不参与 `execute` 的运行时行为，却直接决定
 * 系统提示词里还剩几个工具、以及 codemode 脚本拿到的是对象还是文本。缺一个
 * `exposure:"deferred"` 就等于该工具重新常驻提示词，所以在快照里逐值钉住，不靠人眼。
 * **顺序是契约的一部分**（`src/index.ts` 头注「🔴 注册顺序即工具面契约的一部分」），
 * 因此比对**禁止 sort**。
 *
 * ## `executeDigest` 的归一化口径（为什么不是简单哈希全文）
 * `toString()` 会把缩进、换行、注释一并带出来，直接哈希等于把**排版**也钉成契约，
 * 改个注释就假红，最后只能养成"无脑重刷 golden"的习惯。故先归一：
 *   ① 去块注释 `/* … *\/`；② 去行注释（避开 `://` 里的双斜杠，免得把 URL 字面量当注释吃掉）；
 *   ③ 空白压成单空格；④ 去掉**标点旁的空白**（`f( x )` → `f(x)`）。
 * 于是**注释/排版变更不影响指纹，任何一条语句的变化都会改变指纹**——这才是我们
 * 想钉的性质（"实现体没被调包/没被改"），而不是"字节没变"。
 *
 * ## 口径边界（N4b：已声明、不掩盖）
 * `toString()` 是**运行时**事实，而运行时源码文本取决于**加载环境**：本仓的守卫全跑在
 * vitest 下，Vite 的 SSR 变换会重写 import 绑定（`run(...)` → `__vite_ssr_import_0__.run(...)`），
 * 所以 golden 里的指纹必须在**同一个环境下**取值/重刷。裸 `node` 取到的是**另一组**值
 * （`#111` 实测：4 条指纹全不等）。
 *
 * 因此重刷入口**只有**一个（pi-onedev#111）：
 * ```sh
 * npm run gen:golden
 * ```
 * `scripts/gen-tool-surface-golden.mjs` 用 `vite.createServer().ssrLoadModule()` 走与本模块
 * 同样的 SSR 变换管线（同一个 `collectToolSurface`、同一个 `dist/index.js`），所以它产出的
 * 指纹与守卫在同一环境下的取值**逐字节相同**；脚本自带脏树/过期 dist 前置拒绝，并且
 * **不**被 `gate.sh` 调用（门禁自动改基线比手工改更危险）。
 * 升级 vitest/vite 大版本后 4 个指纹会一起变——那不是缺陷，重跑生成器即可。
 *
 * 判据全在**运行时行为**上：真 import 编译产物、真调默认导出、真收 `registerTool`，
 * 没有一处是源码文本的 grep / `toContain`。
 */
import { createHash } from "node:crypto";

/** 单个工具的注册面条目（7 字段全等即契约）。仅模块内使用，故不导出（knip 会判无用导出）。 */
interface ToolSurfaceEntry {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	/** 完整 JSON Schema（typebox 结构经 JSON 归一为纯数据，可深比较）。 */
	parameters: Record<string, unknown>;
	/** `execute` 的形参个数：M11（加第三个形参）必须被它抓到。 */
	executeArity: number;
	/** `execute` 实现体指纹（去注释 + 空白归一的 sha256）：调换实现体必须被它抓到。 */
	executeDigest: string;
	/** 声明面：`exposure`（缺省写哨兵，见 `UNSPECIFIED_EXPOSURE`）。 */
	exposure: string;
	/** 声明面：`outputSchema`（未声明为 `null`，由 `snapshotProblems` 判红）。 */
	outputSchema: Record<string, unknown> | null;
}

/**
 * 未声明 `exposure` 时的**哨兵**：`exposure` 缺省在宿主语义里等于 `"direct"`（常驻提示词）。
 * 用字符串哨兵而不是 `null`，是为了让 golden 里的差异可读、且让 `snapshotProblems`
 * 能把"没声明"与"声明成 direct"区分开。
 */
const UNSPECIFIED_EXPOSURE = "<未声明 exposure>";

/** 注册面快照：`tools` 的**数组下标即注册顺序**。 */
export interface ToolSurfaceSnapshot {
	tools: ToolSurfaceEntry[];
}

/** 编译产物里 `registerTool` 收到的原始定义（只列本插件真用到的字段）。 */
interface RawToolDef {
	name?: string;
	label?: string;
	description?: string;
	promptSnippet?: string;
	parameters?: unknown;
	exposure?: unknown;
	outputSchema?: unknown;
	execute?: (...args: unknown[]) => unknown;
}

/** JSON 归一：去掉函数 / undefined，只留可深比较的纯数据。 */
function normalizeSchema(value: unknown): Record<string, unknown> {
	return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/**
 * `execute` 实现体指纹：`toString()` → 去注释 → 空白归一（含标点旁空白）→ sha256。
 * 归一化口径、边界与刷新路径见文件头「executeDigest 的归一化口径」。
 */
function executeBodyDigest(fn: (...args: never[]) => unknown): string {
	const body = fn
		.toString()
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1")
		.replace(/\s+/g, " ")
		.replace(/\s*([^A-Za-z0-9_$\s])\s*/g, "$1")
		.trim();
	if (body.length === 0) {
		throw new Error("execute 的源码文本归一后为空：无法为它建指纹（fail-closed）");
	}
	return createHash("sha256").update(body, "utf8").digest("hex");
}

/** fail-closed：字段缺失或类型不对时**抛错**，绝不把 `undefined` 静默快照成"合法值"。 */
function requireString(def: RawToolDef, field: "name" | "label" | "description" | "promptSnippet") {
	const v = def[field];
	if (typeof v !== "string" || v.length === 0) {
		throw new Error(
			`工具 ${def.name ?? "<未命名>"} 的 ${field} 缺失或非非空字符串（实际 ${typeof v}）`
		);
	}
	return v;
}

/**
 * 收集注册面：真的 import 编译产物、真的调用默认导出、把真的 `registerTool` 定义收进数组。
 * @param entryUrl 编译产物入口（如 `dist/index.js` 的 file URL）
 */
export async function collectToolSurface(entryUrl: string): Promise<ToolSurfaceSnapshot> {
	const mod = (await import(entryUrl)) as { default?: unknown };
	if (typeof mod.default !== "function") {
		throw new Error(`入口 ${entryUrl} 的默认导出不是函数（实际 ${typeof mod.default}）`);
	}
	const defs: RawToolDef[] = [];
	// registerCommand 是宿主 API 的一部分（pi-onedev#176 的 /onedev-doctor）：假 api 必须
	// 忠实到"扩展能加载"的程度，否则采集器会因为一个未 stub 的方法而崩（那不是判据，是夹具缺陷）。
	const fakeApi = {
		registerTool: (def: RawToolDef) => void defs.push(def),
		registerCommand: () => undefined,
	};
	(mod.default as (api: unknown) => void)(fakeApi);

	const tools = defs.map((def) => {
		if (typeof def.execute !== "function") {
			throw new Error(`工具 ${def.name ?? "<未命名>"} 的 execute 缺失或非函数`);
		}
		const schema = normalizeSchema(def.parameters);
		if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
			throw new Error(`工具 ${def.name} 的 parameters 非 JSON Schema 对象`);
		}
		return {
			name: requireString(def, "name"),
			label: requireString(def, "label"),
			description: requireString(def, "description"),
			promptSnippet: requireString(def, "promptSnippet"),
			parameters: schema,
			executeArity: def.execute.length,
			executeDigest: executeBodyDigest(def.execute),
			exposure:
				typeof def.exposure === "string" && def.exposure.length > 0
					? def.exposure
					: UNSPECIFIED_EXPOSURE,
			outputSchema:
				def.outputSchema === undefined || def.outputSchema === null
					? null
					: normalizeSchema(def.outputSchema),
		};
	});
	return { tools };
}

/**
 * 注册面里 **execute 的可调用视图**（pi-onedev#175）：传输矩阵/取消/零-op 守卫要跑
 * "真实注册面 -> 真实 execute" 这条链，而不是自己另造一个调用壳。
 *
 * 与 `collectToolSurface` 同一个采集方式（真 import `dist/index.js`、真调默认导出、
 * 真收 `registerTool`），只保留 name + execute（快照字段对执行没有意义）。
 */
export type ToolExecutor = (
	id: string,
	params: Record<string, unknown>,
	signal?: AbortSignal
) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;

export async function collectToolExecutors(entryUrl: string): Promise<Map<string, ToolExecutor>> {
	const mod = (await import(entryUrl)) as { default?: unknown };
	if (typeof mod.default !== "function") {
		throw new Error(`入口 ${entryUrl} 的默认导出不是函数（实际 ${typeof mod.default}）`);
	}
	const defs: RawToolDef[] = [];
	const fakeApi = {
		registerTool: (def: RawToolDef) => void defs.push(def),
		registerCommand: () => undefined,
	};
	(mod.default as (api: unknown) => void)(fakeApi);
	const out = new Map<string, ToolExecutor>();
	for (const def of defs) {
		if (typeof def.name !== "string" || typeof def.execute !== "function")
			throw new Error("注册面里有工具缺少 name/execute，无法构造可调用视图");
		out.set(def.name, def.execute as unknown as ToolExecutor);
	}
	return out;
}

/**
 * 快照自身的合法性（防空集恒真 / 防 schema 归一成空壳）。
 * 返回问题清单，空 = 合法。**同时**施加于实际快照与 golden 快照。
 */
export function snapshotProblems(snapshot: ToolSurfaceSnapshot): string[] {
	const problems: string[] = [];
	const tools = snapshot?.tools;
	if (!Array.isArray(tools) || tools.length === 0) {
		problems.push(
			`快照工具数为 ${Array.isArray(tools) ? tools.length : "非数组"}（防空集恒真：必须非空）`
		);
		return problems;
	}
	for (const [i, t] of tools.entries()) {
		for (const f of ["name", "label", "description", "promptSnippet"] as const) {
			if (typeof t[f] !== "string" || t[f].length === 0)
				problems.push(`tools[${i}].${f} 非非空字符串`);
		}
		if (typeof t.executeArity !== "number") problems.push(`tools[${i}].executeArity 非数字`);
		if (typeof t.exposure !== "string" || t.exposure.length === 0) {
			problems.push(`tools[${i}].exposure 非非空字符串（防数据面归一掏空）`);
		} else if (t.exposure === UNSPECIFIED_EXPOSURE) {
			problems.push(
				`tools[${i}]（${t.name}）未声明 exposure —— 缺省等于 "direct"，即常驻系统提示词（pi-onedev#200 要求全 deferred）`
			);
		}
		const o = t.outputSchema;
		if (o === null || typeof o !== "object" || Array.isArray(o)) {
			problems.push(
				`tools[${i}]（${t.name}）未声明 outputSchema 对象 —— 声明了才必须填 structuredContent（pi-app-drawer#20 决策 3A）`
			);
		} else if (o.type !== "object") {
			problems.push(`tools[${i}].outputSchema 顶层 type 不是 "object"（#28：禁裸 anyOf/oneOf）`);
		}
		if (typeof t.executeDigest !== "string" || !/^[0-9a-f]{64}$/.test(t.executeDigest)) {
			problems.push(`tools[${i}].executeDigest 不是 64 位 sha256 十六进制（防实现体指纹缺失）`);
		}
		const p = t.parameters;
		if (p === null || typeof p !== "object" || p.type !== "object") {
			problems.push(`tools[${i}].parameters 不是 type:"object" 的 schema（防 JSON 归一掏空）`);
		} else if (Object.keys(p.properties ?? {}).length === 0) {
			problems.push(`tools[${i}].parameters.properties 为空（防 JSON 归一掏空）`);
		}
	}
	return problems;
}

function typeName(v: unknown): string {
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	return typeof v;
}

/** 递归比对，把差异落到 `tools[7].label` 这样的路径上（数组按下标比 ⇒ 顺序参与判据）。 */
function walk(path: string, a: unknown, b: unknown, out: string[]): void {
	if (Object.is(a, b)) return;
	const ta = typeName(a);
	const tb = typeName(b);
	if (ta !== tb) {
		out.push(`${path}: 类型 ${ta} ≠ ${tb}`);
		return;
	}
	if (ta === "array") {
		const aa = a as unknown[];
		const ba = b as unknown[];
		if (aa.length !== ba.length) out.push(`${path}.length: ${aa.length} ≠ ${ba.length}`);
		for (let i = 0; i < Math.max(aa.length, ba.length); i += 1) {
			walk(`${path}[${i}]`, aa[i], ba[i], out);
		}
		return;
	}
	if (ta === "object") {
		const ao = a as Record<string, unknown>;
		const bo = b as Record<string, unknown>;
		// 对象**键的声明顺序不参与判据**（按名排序后比对）：JSON Schema 的 `properties`
		// 键重排是**语义等价**的合法重构（#46 已声明的 N2 边界：应判绿，不是漏判）。
		// 数组下标则不排序——注册顺序是契约的一部分（M6 必须红），两者不要混同。
		const keys = [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort();
		for (const k of keys) {
			if (!(k in ao)) {
				out.push(`${path}.${k}: 实际缺失（golden 有）`);
				continue;
			}
			if (!(k in bo)) {
				out.push(`${path}.${k}: 实际多出（golden 无）`);
				continue;
			}
			walk(`${path}.${k}`, ao[k], bo[k], out);
		}
		return;
	}
	out.push(`${path}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);
}

/**
 * 全等差异（**不 sort**：数组下标即注册顺序，M6 调序必须红）。
 * 空数组 = 与 golden 完全一致。
 */
export function diffToolSurfaceSnapshot(
	actual: ToolSurfaceSnapshot,
	golden: ToolSurfaceSnapshot
): string[] {
	const out: string[] = [];
	const n = Math.max(actual.tools.length, golden.tools.length);
	if (actual.tools.length !== golden.tools.length) {
		out.push(`tools.length: ${actual.tools.length} ≠ ${golden.tools.length}`);
	}
	for (let i = 0; i < n; i += 1) walk(`tools[${i}]`, actual.tools[i], golden.tools[i], out);
	return out;
}

/** 解析并校验 golden 文件文本；结构不对直接抛错（fail-closed，绝不静默退化成空快照）。 */
export function parseGoldenSnapshot(text: string, origin: string): ToolSurfaceSnapshot {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		throw new Error(`golden ${origin} 不是合法 JSON：${(e as Error).message}`);
	}
	const snapshot = parsed as ToolSurfaceSnapshot;
	const problems = snapshotProblems(snapshot);
	if (problems.length > 0) {
		throw new Error(`golden ${origin} 不合法：${problems.join("; ")}`);
	}
	return snapshot;
}
