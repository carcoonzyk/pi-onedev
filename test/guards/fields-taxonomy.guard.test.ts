/**
 * 守卫：工单字段清单的**单一来源**（pi-onedev#151）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫要防的病史
 * ---------------------------------------------------------------------------
 * `fields` 的说明曾写「**自定义**字段写入」，示例只给一个多值枚举字段 ⇒ 调用方（人和
 * agent）推断 `Type` / `Priority` 这类系统自带字段不能写。而一手事实是它们**全部**是
 * `GlobalIssueSetting.fieldSpecs`，走同一条 `POST /issues/{id}/fields`。
 * 能力在，路标错。
 *
 * 修法的判据不是「文案里写了 Type 就行」（那只是又一次手写清单），而是：
 *   - 常量 `KNOWN_ISSUE_FIELDS` 与本实例字段池快照的 name 集合**精确相等**
 *     （例外：快照里仍在、但已退役的字段——见 `RETIRED_IN_SNAPSHOT`，自带哨兵）；
 *   - 工具文案**由该常量渲染**（把清单换成只含 `Priority`，文案里的 `Type` 必须一起消失）；
 *   - `create` / `update` / `close|reopen` 三段路标**各自独立**（端点与语义不同，
 *     不许共用一段话糊过去）。
 *
 * ## 判据纪律（对齐 APPEND_SYSTEM 的 Q2 / C2 / Q6）
 *   - **结构性相等而非文本包含**：主判据是集合相等（两个方向都查：漏登记 / 多登记）。
 *   - **负控可判别（C2）**：从字段池里摘掉 `Priority` ⇒ 差异必须**点名 Priority** 且
 *     只点名它；给常量注入一个实例上不存在的字段名同理。
 *   - **注入渲染轴**：`fieldsParamDescription(["Priority"])` 必须**不含**其余字段名
 *     ——这是「文案不是第二份真相源」的可测形态（改常量 ⇒ 文案跟着变）。
 *   - **无位置哨兵**：扫描域是本实例字段池快照的整份 JSON 字段表，逐项比对。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 跑**编译产物**（与其余守卫同一条路：dist 才是宿主真正加载的东西）。
 * 用 `new URL(...)` 动态 import：`tsconfig` 只 include `src`，测试文件不参与类型检查，
 * 静态 import dist 会让编辑器/LSP 找不到声明（守卫的判据是运行时行为，不是类型）。
 */
const known = await import(new URL("../../dist/issues/known-fields.js", import.meta.url).pathname);
const { registerIssueTool } = await import(
	new URL("../../dist/tools/issue.js", import.meta.url).pathname
);
const {
	KNOWN_ISSUE_FIELDS,
	diffKnownIssueFields,
	fieldsCreateDescription,
	fieldsParamDescription,
	fieldsUpdateDescription,
	promptFieldsDescription,
} = known;

/** 本实例字段池快照（`/tod/get-valid-issue-fields` + `/settings/issue` 的真实抓取）。 */
const SNAPSHOT_REL = "test/support/instance-bootstrap-snapshot.json";
const snapshot = JSON.parse(
	readFileSync(new URL(`../../${SNAPSHOT_REL}`, import.meta.url), "utf8")
) as { fields?: Record<string, unknown> };
/** 字段池的 name 集合（域由数据定义：快照里有几个字段就比几个）。 */
/**
 * 快照是在 pi-onedev#155 之前抓的：旧的复合标签字段仍在实例字段池里，但**本仓已退役**它
 * （`KNOWN_ISSUE_FIELDS` 不再包含它，且 `src/` 零引用由 `tags-retirement` 守卫钉死）。
 * 故这里把它从对比域里显式豁免——但**声明自带哨兵**（`A0`）：它在快照里必须恰好还在，
 * 一旦快照重新抓取、字段真从实例消失，`A0` 会红，强制把这条豁免删掉。
 */
const RETIRED_IN_SNAPSHOT = ["Tags"];
const POOL_NAMES = Object.keys(snapshot.fields ?? {}).filter(
	(name) => !RETIRED_IN_SNAPSHOT.includes(name)
);

/** 抓取真实注册面里的 `fields` 参数说明（真调 registerTool，不读源码文本）。 */
interface CapturedTool {
	description?: string;
	parameters?: { properties?: Record<string, { description?: string }> };
}
function captureIssueTool(): CapturedTool {
	let captured: CapturedTool | undefined;
	const api = {
		registerTool: (def: CapturedTool) => {
			captured = def;
		},
	};
	// 只实现本工具用得到的那一个成员：判据是「注册进来说了什么」，不是完整宿主 API。
	registerIssueTool(api);
	if (!captured) throw new Error("onedev_issue 没有调用 registerTool（注册面为空）");
	return captured;
}

describe("guard: 工单字段清单的单一来源（pi-onedev#151）", () => {
	it("A0. 退役豁免哨兵：快照池里恰好仍有这一个已退役字段（重抓后必须删豁免）", () => {
		const stillThere = Object.keys(snapshot.fields ?? {}).filter((n) =>
			RETIRED_IN_SNAPSHOT.includes(n)
		);
		expect(stillThere).toEqual(RETIRED_IN_SNAPSHOT);
	});

	it("A. KNOWN_ISSUE_FIELDS 的 name 集合 == 本实例字段池快照的 name 集合（精确相等）", () => {
		// 防空集恒真：快照与常量都必须非空，否则下面的相等断言会退化成 [] == []。
		expect(POOL_NAMES.length).toBeGreaterThan(0);
		expect(KNOWN_ISSUE_FIELDS.length).toBeGreaterThan(0);
		// 常量本身不含重复（去重后再比，否则重复项会被相等关系吃掉）。
		expect(new Set(KNOWN_ISSUE_FIELDS).size).toBe(KNOWN_ISSUE_FIELDS.length);
		// 结构性相等：不是「包含」，是两个方向的差集都为空。
		expect([...KNOWN_ISSUE_FIELDS].sort()).toEqual([...POOL_NAMES].sort());
		expect(diffKnownIssueFields(POOL_NAMES)).toEqual({ missing: [], unexpected: [] });
	});

	it("B. 负控（C2）：字段池少 Priority ⇒ 守卫点名 Priority，且只点名它", () => {
		const withoutPriority = POOL_NAMES.filter((n) => n !== "Priority");
		expect(diffKnownIssueFields(withoutPriority)).toEqual({
			missing: ["Priority"],
			unexpected: [],
		});
	});

	it("C. 负控（C2）：字段池多出一个实例上不存在的字段名 ⇒ 点名它", () => {
		expect(diffKnownIssueFields([...POOL_NAMES, "Sprint"])).toEqual({
			missing: [],
			unexpected: ["Sprint"],
		});
	});

	it("D. 注册面的 fields 说明由常量渲染：不含「自定义」限定词，且点名全部字段", () => {
		const tool = captureIssueTool();
		const desc = tool.parameters?.properties?.fields?.description;
		expect(typeof desc).toBe("string");
		// 说明必须就是渲染函数的输出（单一来源，不是另写一段）。
		expect(desc).toBe(fieldsParamDescription());
		for (const name of KNOWN_ISSUE_FIELDS) expect(desc).toContain(name);
		// 「自定义字段」这个限定词是本病灶：它在，调用方就会以为系统字段不可写。
		expect(desc).not.toContain("自定义字段");
		expect(String(tool.description)).not.toContain("自定义字段");
	});

	it("E. 注入渲染轴：常量只含 Priority 时，说明里的 Type/Build/Assignees 必须消失", () => {
		const onlyPriority = ["Priority"];
		const desc = fieldsParamDescription(onlyPriority);
		expect(desc).toContain("Priority");
		for (const gone of ["Type", "Build", "Assignees"]) {
			expect(desc).not.toContain(gone);
		}
		// 示例同样由清单渲染：只含 Priority 时不会冒出多值示例里的 Type。
		const updateOnlyPriority = fieldsUpdateDescription(onlyPriority);
		expect(updateOnlyPriority).not.toContain("Type");
		expect(updateOnlyPriority).toContain('{"Priority":"Major"}');
		// 反向：默认清单（= 实例字段池里的受支持部分）下示例里必须有多值 Type 那条。
		const updateDefault = fieldsUpdateDescription();
		expect(updateDefault).toContain('{"Priority":"Major"}');
		expect(updateDefault).toContain('{"Type":["Bug","wayfinder"]}');
	});

	it("F. 三段路标不同源：update / create / close|reopen 各自点名自己的端点且互不相等", () => {
		const update = fieldsUpdateDescription();
		const create = fieldsCreateDescription();
		const prompt = promptFieldsDescription();

		// 各自点名自己的机制（这三条是三种不同的服务端行为，不是同一件事的三种说法）。
		expect(update).toContain("POST /issues/{id}/fields");
		expect(update).toContain("整体替换");
		expect(create).toContain("POST /issues");
		expect(create).not.toContain("POST /issues/{id}/fields");
		expect(create).toContain("建单");
		expect(prompt).toContain("state-transitions");
		expect(prompt).toContain("promptFields");
		expect(prompt).not.toContain("POST /issues/{id}/fields");

		// 两两不相等：共用一段文案会让「整替写入」与「流转必填」在调用方心里同义。
		expect(new Set([update, create, prompt]).size).toBe(3);

		// 参数说明是**拼装**，不是第二份手写：三段必须原样出现在拼装结果里。
		const composed = fieldsParamDescription();
		for (const clause of [update, create, prompt]) expect(composed).toContain(clause);
	});
});
