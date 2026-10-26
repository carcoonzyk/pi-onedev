#!/usr/bin/env node
/**
 * 实例 bootstrap 的**只读**校验器：`Tags` 多值 ChoiceField + `Blocks` 的 opposite 名
 * （pi-onedev#113，回填 #89 / #97 没有留下的可重放产物）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这里只有「校验」，没有「provision 脚本」
 * ---------------------------------------------------------------------------
 * `#85` 实测：`POST /~api/settings/issue` **无条件**置 `reconciled=false`
 * （`SettingResource.java:314`），而复原通道**只有 UI**（`WorkflowReconcilePanel.java:355-363`，
 * 无 REST 等价端点）。⇒ 一份走 REST 的「重建脚本」会把实例钉在 `reconciled=false`，
 * 然后仍要人点一次 UI：**比人工清单更差**（多一步且多一个失败面）。
 * UI 侧只在**破坏性变更**（改名 / 删选项值 / 删字段）时才置 false
 * （`FieldEditPanel.java:103`、`:112`、`IssueFieldListPage` 删除分支），
 * 所以「只加不删」的 UI 路径全程 `reconciled=true`。
 *
 * ⇒ 写侧产物只能是人工清单（`docs/agents/instance-bootstrap.md`）；
 *   **机器能做的只有只读回读**——也就是本文件。它不发任何写请求（无 POST/PUT/PATCH/DELETE），
 *   故天然幂等：连跑两次输出逐字相同（实测见清单 §4）。
 *
 * ## 用法
 *   1) 在实例页面（任一 `https://<host>/...` 页）的 DevTools 控制台跑清单 §4 的取快照片段，
 *      它会 `copy()` 一份 `{fields, links, setting:{reconciled, fieldSpecs}}`；
 *   2) 存成 snap.json，然后：
 *
 *        node scripts/verify-instance-bootstrap.mjs snap.json
 *        cat snap.json | node scripts/verify-instance-bootstrap.mjs -      # 或走 stdin
 *
 * 退出码：0 = 全部 14 条轴 PASS；1 = 有 FAIL（逐条点名轴 id）；2 = 用法/JSON 错。
 *
 * ## 为什么期望值写在这里（而不是文档里）
 * 期望值是**常量**，只能有一份。文档 `docs/agents/instance-bootstrap.md` 里的规格表由
 * `test/guards/instance-bootstrap.guard.test.ts` 与本文件的 `BOOTSTRAP_SPEC` 逐项对拍——
 * 任一侧漂移（改色值 / 改枚举 / 少一个 `Blocked By`）都会当场判红。
 * 真实抓取的旁证快照在 `test/support/instance-bootstrap-snapshot.json`（同一守卫消费）。
 */

/** 本清单钉死的规格：`#89` 的 5 组枚举色 + `#97` 的 5 个 link 名。 */
export const BOOTSTRAP_SPEC = Object.freeze({
	fieldName: "Tags",
	field: Object.freeze({
		"@type": "ChoiceField",
		allowMultiple: true,
		allowEmpty: false,
		// #89：关掉「Prompt upon issue open」——否则新票会被补一个 `"Tags": null` 位
		// （`DefaultIssueService.addMissingFields`），让「精确集合相等」的断言不可写。
		promptUponIssueOpen: false,
		applicableProjects: null,
	}),
	choices: Object.freeze([
		{ value: "wayfinder:map", color: "#1f6feb" },
		{ value: "wayfinder:research", color: "#8250df" },
		{ value: "wayfinder:prototype", color: "#bf8700" },
		{ value: "wayfinder:grilling", color: "#cf222e" },
		{ value: "wayfinder:task", color: "#1a7f37" },
	]),
	// 5 项**精确集合**。`Related` 补 opposite 会让它变 6 项 ⇒ 这条同时是
	// 「Related 不得补 opposite」（#97 否定项）的机器判据。
	linkNames: Object.freeze(["Sub Issues", "Parent Issue", "Related", "Blocks", "Blocked By"]),
});

/** `get-valid-issue-fields` 对多值 ChoiceField 的 description 是这句自然语言（#85）。 */
function expectedTagsDescription() {
	return `Expects one or more of: ${BOOTSTRAP_SPEC.choices.map((c) => c.value).join(", ")}`;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = (v) => {
	try {
		return JSON.stringify(v);
	} catch {
		return String(v);
	}
};

/**
 * 断言一份快照。**恒产生 14 行**（缺字段时对应轴照样报 FAIL，而不是静默跳过——
 * 否则「字段整个没了」会退化成「没有断言要跑」的假绿）。
 *
 * @param {{fields?: unknown, links?: unknown, setting?: unknown}} snapshot
 * @returns {{lines: string[], failures: string[], total: number}}
 */
export function assertBootstrap(snapshot) {
	const lines = [];
	const failures = [];
	let total = 0;
	/** @returns {boolean} */
	const ok = (id, name, cond, detail) => {
		total += 1;
		if (!cond) failures.push(`${id} ${name}`);
		lines.push(`${cond ? "PASS" : "FAIL"} ${id} ${name}${detail ? ` —— ${detail}` : ""}`);
		return cond;
	};

	const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
	const validFields = snap.fields && typeof snap.fields === "object" ? snap.fields : {};
	const setting = snap.setting && typeof snap.setting === "object" ? snap.setting : {};
	const fieldSpecs = Array.isArray(setting.fieldSpecs) ? setting.fieldSpecs : [];
	const linkNames = Array.isArray(snap.links) ? snap.links : [];

	// ── A 轴：Tags 字段（get-valid-issue-fields 面） ─────────────────────────
	const tagsValid = validFields[BOOTSTRAP_SPEC.fieldName];
	ok("A1", "get-valid-issue-fields 含 Tags", tagsValid !== undefined, show(tagsValid));
	const tv = tagsValid && typeof tagsValid === "object" ? tagsValid : {};
	ok(
		"A1a",
		"type=array + uniqueItems + items.type=string",
		tv.type === "array" && tv.uniqueItems === true && !!tv.items && tv.items.type === "string",
		show(tv)
	);
	ok(
		"A1b",
		"description 逐个点名 5 个枚举（顺序亦然）",
		tv.description === expectedTagsDescription(),
		show(tv.description)
	);

	// ── A2 轴：Tags 字段（settings/issue 面：allowMultiple / color 只在这里可判） ──
	const tags = fieldSpecs.find((f) => f && f.name === BOOTSTRAP_SPEC.fieldName) || {};
	const spec = BOOTSTRAP_SPEC.field;
	ok("A2", "settings/issue.fieldSpecs 含 Tags", !!tags.name, show(tags.name));
	ok(
		"A2a",
		"@type=ChoiceField + allowMultiple=true + allowEmpty=false",
		tags["@type"] === spec["@type"] &&
			tags.allowMultiple === spec.allowMultiple &&
			tags.allowEmpty === spec.allowEmpty,
		`${tags["@type"]} allowMultiple=${tags.allowMultiple} allowEmpty=${tags.allowEmpty}`
	);
	ok(
		"A2b",
		"promptUponIssueOpen=false（关掉 Prompt upon issue open）",
		tags.promptUponIssueOpen === spec.promptUponIssueOpen,
		show(tags.promptUponIssueOpen)
	);
	ok(
		"A2c",
		"applicableProjects=null（不得把选项限定到项目）",
		tags.applicableProjects === spec.applicableProjects,
		show(tags.applicableProjects)
	);
	const provider =
		tags.choiceProvider && typeof tags.choiceProvider === "object" ? tags.choiceProvider : {};
	const choices = Array.isArray(provider.choices) ? provider.choices : [];
	ok(
		"A2d",
		"choiceProvider=SpecifiedChoices 且恰好 5 个选项",
		provider["@type"] === "SpecifiedChoices" && choices.length === BOOTSTRAP_SPEC.choices.length,
		`${provider["@type"]} n=${choices.length}`
	);
	ok(
		"A2e",
		"选项 (value,color) 精确序列相等",
		same(
			choices.map((c) => [c?.value, c?.color]),
			BOOTSTRAP_SPEC.choices.map((c) => [c.value, c.color])
		),
		show(choices.map((c) => [c?.value, c?.color]))
	);
	ok(
		"A2f",
		"每个选项 applicableProjects=null（雷区：别写进第三列）",
		choices.length > 0 && choices.every((c) => c?.applicableProjects === null),
		show(choices.map((c) => c?.applicableProjects))
	);
	ok(
		"A2g",
		"无默认值（defaultValueProvider / defaultMultiValueProvider 均 null）",
		tags.defaultValueProvider === null && tags.defaultMultiValueProvider === null,
		`${show(tags.defaultValueProvider)} / ${show(tags.defaultMultiValueProvider)}`
	);

	// ── B 轴：link 名（get-valid-issue-links 面） ────────────────────────────
	ok(
		"B1",
		"get-valid-issue-links 恰好 5 项",
		linkNames.length === BOOTSTRAP_SPEC.linkNames.length,
		show(linkNames)
	);
	ok(
		"B1a",
		"名字集合精确相等（含 Blocked By；Related 不得多出 opposite）",
		same([...linkNames].sort(), [...BOOTSTRAP_SPEC.linkNames].sort()),
		show(linkNames)
	);

	// ── C 轴：全程未走 REST 写 ─────────────────────────────────────────────
	ok(
		"C1",
		"settings/issue.reconciled=true（未被打脏）",
		setting.reconciled === true,
		show(setting.reconciled)
	);

	return { lines, failures, total };
}

/** 把 `assertBootstrap` 的结果渲染成人类可读报告（CLI 与测试共用一份措辞）。 */
export function reportBootstrap(result) {
	const passed = result.total - result.failures.length;
	const verdict =
		result.failures.length === 0
			? `BOOTSTRAP: PASS (${passed}/${result.total})`
			: `BOOTSTRAP: FAIL (${passed}/${result.total}) ${show(result.failures)}`;
	return [...result.lines, verdict].join("\n");
}

const USAGE = "用法：node scripts/verify-instance-bootstrap.mjs <snap.json|->";

async function readSnapshot(arg) {
	if (arg === "-") {
		const chunks = [];
		for await (const chunk of process.stdin) chunks.push(chunk);
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}
	const { readFileSync } = await import("node:fs");
	return JSON.parse(readFileSync(arg, "utf8"));
}

async function main() {
	const arg = process.argv[2];
	if (!arg || arg === "--help" || arg === "-h") {
		console.error(USAGE);
		process.exit(2);
	}
	let snapshot;
	try {
		snapshot = await readSnapshot(arg);
	} catch (e) {
		console.error(`无法读取快照 ${arg}：${e instanceof Error ? e.message : String(e)}`);
		console.error(USAGE);
		process.exit(2);
	}
	const result = assertBootstrap(snapshot);
	console.log(reportBootstrap(result));
	process.exit(result.failures.length === 0 ? 0 : 1);
}

// 只在被直接执行时跑 CLI（供测试 import 而不触发 process.exit）。
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
	await main();
}
