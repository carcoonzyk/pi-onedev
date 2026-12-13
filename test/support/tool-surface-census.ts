/**
 * golden → **槽全集**的机械枚举（pi-onedev#211）。
 *
 * ---------------------------------------------------------------------------
 * 为什么派生源是 golden，不是 dist 反射、也不是手写常量（`#209` resolution 13561 §1）
 * ---------------------------------------------------------------------------
 * - 否决"运行时反射 dist"：dist 过期正是 `#111` 专防的静默错误 —— 派生源可能旧，判据就跟着旧。
 *   本模块的输入是**已提交的 golden 文件**，它过期会让 `tool-surface-golden.guard` 先红。
 * - 否决"手写常量"：造第二份 action 枚举且无同步机制。
 *
 * ---------------------------------------------------------------------------
 * 槽 id 的派生规则（与 `src/tool-surface-map.ts` 头注「槽的身份怎么来」同一条）
 * ---------------------------------------------------------------------------
 * - 有 `action` 枚举：每个 `const` 一个槽，id = `<工具名>.<action>`；
 * - 无 `action` 参数（单动作工具，今天的 `onedev_ready`）：id = `<工具名>`，**仍是 1 槽**。
 *
 * 全部 fail-closed：形状不认识就抛错，绝不"枚举不出来 ⇒ 空集 ⇒ 恒真"。
 * 本模块只摊平事实；**归属判决**不在这里（那是 map 的事），两边由 `slotCensus` 对账。
 */

/** 工具条目里本模块真正读到的两个字段（golden 的 `parameters` 是完整 JSON Schema）。 */
interface GoldenToolLike {
	name?: unknown;
	parameters?: unknown;
}

/** JSON Schema 片段里只认 `anyOf[].const` 这一种 union 写法（今天 typebox 的产出形态）。 */
function actionConsts(schema: unknown): string[] | null {
	if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
		throw new Error("golden 工具的 parameters 不是对象（防空壳）");
	}
	const properties = (schema as { properties?: unknown }).properties;
	if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
		throw new Error("golden 工具的 parameters.properties 不是对象（防空壳）");
	}
	const action = (properties as Record<string, unknown>).action;
	if (action === undefined) return null;
	const anyOf = (action as { anyOf?: unknown }).anyOf;
	if (!Array.isArray(anyOf) || anyOf.length === 0) {
		throw new Error(
			`action 参数没有 anyOf 分支（实际 ${JSON.stringify(action).slice(0, 120)}）：枚举形状变了就必须先改本模块，不许静默派生空集`
		);
	}
	const consts: string[] = [];
	for (const branch of anyOf) {
		const v = (branch as { const?: unknown } | null)?.const;
		if (typeof v !== "string" || v.length === 0) {
			throw new Error(`action 的 anyOf 分支缺少非空字符串 const：${JSON.stringify(branch)}`);
		}
		consts.push(v);
	}
	return consts;
}

/** 单个工具贡献的槽 id（有 action ⇒ 每 action 一槽；无 action ⇒ 工具名一槽）。 */
function slotsOfTool(tool: GoldenToolLike): string[] {
	const name = tool?.name;
	if (typeof name !== "string" || name.length === 0) {
		throw new Error(`golden 里有工具缺少非空字符串 name：${JSON.stringify(tool?.name)}`);
	}
	const consts = actionConsts(tool.parameters);
	return consts === null ? [name] : consts.map((action) => `${name}.${action}`);
}

/**
 * golden 整体 → 槽全集（**按 golden 里的工具顺序、action 书写顺序**摊平）。
 * 顺序不是判据（判据是集合对账），但保持确定性，让失败日志可逐字比对。
 */
export function goldenSlotIds(golden: { tools?: unknown }): string[] {
	const tools = golden?.tools;
	if (!Array.isArray(tools) || tools.length === 0) {
		throw new Error(
			`golden 的 tools 不是非空数组（实际 ${Array.isArray(tools) ? "空数组" : typeof tools}）：防空集恒真`
		);
	}
	return tools.flatMap((tool) => slotsOfTool(tool as GoldenToolLike));
}
