/**
 * 判据工具：11 个 `onedev_*` 工具的**注册面快照**（pi-onedev#45；reviewer F1/F2）。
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
 * 快照 = 11 条**按注册顺序**（数组下标即注册序）的条目，每条 6 个字段：
 * `name` / `label` / `description` / `promptSnippet` / `parameters`（完整 JSON Schema）
 * / `executeArity`（execute 形参个数）。**顺序是契约的一部分**（`src/index.ts` 头注
 * 「🔴 注册顺序即工具面契约的一部分」），因此比对**禁止 sort**。
 *
 * 判据全在**运行时行为**上：真 import 编译产物、真调默认导出、真收 `registerTool`，
 * 没有一处是源码文本的 grep / `toContain`。
 */

/** 单个工具的注册面条目（6 字段全等即契约）。仅模块内使用，故不导出（knip 会判无用导出）。 */
interface ToolSurfaceEntry {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	/** 完整 JSON Schema（typebox 结构经 JSON 归一为纯数据，可深比较）。 */
	parameters: Record<string, unknown>;
	/** `execute` 的形参个数：M11（加第三个形参）必须被它抓到。 */
	executeArity: number;
}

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
	execute?: (...args: unknown[]) => unknown;
}

/** JSON 归一：去掉函数 / undefined，只留可深比较的纯数据。 */
function normalizeSchema(value: unknown): Record<string, unknown> {
	return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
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
	const fakeApi = { registerTool: (def: RawToolDef) => void defs.push(def) };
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
		};
	});
	return { tools };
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
