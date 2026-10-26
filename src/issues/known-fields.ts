/**
 * 工单**字段清单的唯一来源**（pi-onedev#151）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这个模块（病史）
 * ---------------------------------------------------------------------------
 * `fields` 的说明过去写的是「**自定义**字段写入」，示例只给一个多值枚举字段。于是调用方
 * （人和 agent）合理推断：`Type` / `Priority` 这类系统自带字段不能写 —— 但一手事实相反：
 * `Type / Priority / Build / Assignees` 在 OneDev 里**全部**是
 * `GlobalIssueSetting.fieldSpecs`（`Issue` 实体本身没有 type/priority 属性），走的是
 * **同一条** `POST /issues/{id}/fields`。能力在，路标错。
 *
 * 修法不是「再写一份更准的文案」，而是让**清单只有一份**：常量 `KNOWN_ISSUE_FIELDS` 是
 * 唯一真相源，工具描述里的字段名与示例都由它渲染。这样「文案里手写第二份清单」在结构上
 * 不成立 —— 改了常量，文案自动跟着变；常量漏了字段，守卫（`test/guards/fields-taxonomy.guard.test.ts`）
 * 对着本实例字段池快照**点名**判红。
 *
 * ---------------------------------------------------------------------------
 * 为什么三个 action 的写法**必须**是三段独立文案
 * ---------------------------------------------------------------------------
 * | action | 走哪条端点 | 语义 |
 * | --- | --- | --- |
 * | `update` | `POST /issues/{id}/fields` | **整体替换**该字段值，写后回读校验 |
 * | `create` | `POST /issues` 的 `fields` 键 | 建单时同批写入（服务端先校验再建单） |
 * | `close`/`reopen` | `POST /issues/{id}/state-transitions` 的 `fields` | 工作流 **promptFields**，只对本次流转生效 |
 *
 * 三者共用一个参数名 `fields`，但**不是同一件事**：把它们糊成一段话，调用方就会拿
 * 「整体替换」的心智去做流转必填字段的补齐（或反过来）。故这里是三个渲染函数，各自
 * 独立可测、各自点名自己的端点；`fieldsParamDescription` 只是把三段**拼装**成参数说明，
 * 不新增任何事实。
 */

/**
 * 本仓支持的工单字段清单（= OneDev `GlobalIssueSetting.fieldSpecs` 的 display name）。
 *
 * 顺序即文档里的展示顺序；**不是**协议顺序（服务端不承诺字段顺序）。
 * 唯一性由守卫钉住（对着 `test/support/instance-bootstrap-snapshot.json` 的字段池快照
 * 做**精确集合相等**，不是包含关系）。
 *
 * pi-onedev#155：`Type` 是地图/角色的**唯一**载体，旧的复合标签字段已退役，故**不在**这张
 * 清单里（`test/guards/tags-retirement.guard.test.ts` 精确钉住“零残留”）。
 */
export const KNOWN_ISSUE_FIELDS = ["Type", "Priority", "Build", "Assignees"] as const;

export type KnownIssueField = (typeof KNOWN_ISSUE_FIELDS)[number];

/** 字段清单的人类可读形态（渲染用；没有第二份手写清单）。 */
export function knownFieldNames(names: readonly string[] = KNOWN_ISSUE_FIELDS): string {
	return names.join(" / ");
}

export interface KnownFieldDiff {
	/** 常量里有、实例字段池里没有的字段名。 */
	missing: string[];
	/** 实例字段池里有、常量里没有的字段名。 */
	unexpected: string[];
}

/**
 * 常量 vs 某个字段池（`/tod/get-valid-issue-fields` 的 name 集合）的**双向**差异。
 *
 * 两个方向都查：漏登记（`missing`）与多加一个不存在的字段名（`unexpected`）都会让
 * 「文案里点名的字段 = 实例上真能写的字段」这条不变量失守。纯函数，故守卫可以拿
 * 变异过的字段池直接驱动它，而不必改源码。
 */
export function diffKnownIssueFields(poolNames: readonly string[]): KnownFieldDiff {
	const pool = new Set(poolNames);
	const known = new Set<string>(KNOWN_ISSUE_FIELDS);
	return {
		missing: KNOWN_ISSUE_FIELDS.filter((f) => !pool.has(f)),
		unexpected: [...pool].filter((f) => !known.has(f)).sort(),
	};
}

/**
 * 示例同样由清单渲染（不是手写常量）：清单里没有 `Priority` 时，示例里也不会冒出 `Priority`。
 *
 * 这正是「文案不是第二份真相源」的可测形态 —— 守卫把清单注入成 `["Priority"]`，示例里的
 * 多值 `Type` 形必须一起消失。`Type` 在实例上已是多值 ChoiceField，所以它只出现在多值
 * 示例里；单值示例用 `Priority`（仍是单值枚举）。
 */
function fieldExamples(names: readonly string[]): { single?: string; multi?: string } {
	const single: Record<string, string> = {};
	if (names.includes("Priority")) single.Priority = "Major";
	return {
		...(Object.keys(single).length > 0 ? { single: JSON.stringify(single) } : {}),
		...(names.includes("Type") ? { multi: JSON.stringify({ Type: ["Bug", "wayfinder"] }) } : {}),
	};
}

/** `update` 段：整替字段写入 + 写后回读。 */
export function fieldsUpdateDescription(names: readonly string[] = KNOWN_ISSUE_FIELDS): string {
	const ex = fieldExamples(names);
	const single = ex.single === undefined ? "" : `单值 ${ex.single}`;
	const multi = ex.multi === undefined ? "" : `多值 ${ex.multi}`;
	const shown = [single, multi].filter((s) => s.length > 0).join("；");
	const examples = shown.length > 0 ? `示例：${shown}。` : "";
	return `update：写工单字段（键 = 字段 display name，与本实例字段池同名；多值字段用数组）——走 POST /issues/{id}/fields，**整体替换**该字段的值，写后回读校验，不碰 title/description。${examples}非法值/不存在的字段 ⇒ VALIDATION 信封点名字段并列可选值；空对象 / null / 非标量值在发请求前就报错`;
}

/** `create` 段：字段随建单一同写入（服务端先校验再建单）。 */
export function fieldsCreateDescription(names: readonly string[] = KNOWN_ISSUE_FIELDS): string {
	const ex = fieldExamples(names);
	const examples = ex.single === undefined ? "" : `（如 ${ex.single}）`;
	return `create：同一份字段集${examples}随 POST /issues 的 fields 键在**建单时**写入——服务端先校验再建单，非法值不会留下半张票；票已建出后回读不一致只给 fieldsWarning（工单是既成事实，不静默报成建单失败）`;
}

/** `close` / `reopen` 段：promptFields，只对本次流转生效。 */
export function promptFieldsDescription(names: readonly string[] = KNOWN_ISSUE_FIELDS): string {
	return `close/reopen：这里的 fields 是状态流转的 **promptFields**（工作流对本条流转要求的必填字段，如 {"Resolution":"Fixed"}；字段名同样是 display name，但取值的真相源是工作流配置，不是上面的字段池 ${knownFieldNames(names)}）——随 POST /issues/{id}/state-transitions 发送、只对本次流转生效，**不是**上面的整替字段写入；要求的字段名/取值以实例工作流配置为准（缺字段时错误 hint 会点名）`;
}

/** `fields` 参数的完整说明：三段独立文案的顺序拼装（不含任何新事实）。 */
export function fieldsParamDescription(names: readonly string[] = KNOWN_ISSUE_FIELDS): string {
	return `工单字段写入（键 = 字段 display name，可用字段池：${knownFieldNames(names)}）。三段路标各不相同：${fieldsUpdateDescription(names)}；${fieldsCreateDescription(names)}；${promptFieldsDescription(names)}`;
}
