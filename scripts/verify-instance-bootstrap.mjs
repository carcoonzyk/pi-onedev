#!/usr/bin/env node
/**
 * 实例 bootstrap 的**只读**校验器：`Blocks` 的 opposite 名 `Blocked By`（pi-onedev#113，回填 #97）。
 *
 * pi-onedev#155：旧的复合标签字段（`wayfinder:*` 枚举）已整体退役，角色/地图语义 100%
 * 落在 `Type` 里 ⇒ 本校验器**不再**检查任何自定义字段，只剩 link 名与 `reconciled`。
 * 「字段不得被重新引入」由 `test/guards/tags-retirement.guard.test.ts` 机器化钉死。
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
 *   1) 在实例页面（任一 `https://<host>/...` 页）的 DevTools 控制台跑清单的取快照片段，
 *      它会 `copy()` 一份 `{links, setting:{reconciled}}`；
 *   2) 存成 snap.json，然后：
 *
 *        node scripts/verify-instance-bootstrap.mjs snap.json
 *        cat snap.json | node scripts/verify-instance-bootstrap.mjs -      # 或走 stdin
 *
 * 退出码：0 = 全部 3 条轴 PASS；1 = 有 FAIL（逐条点名轴 id）；2 = 用法/JSON 错。
 *
 * ## 为什么期望值写在这里（而不是文档里）
 * 期望值是**常量**，只能有一份。文档 `docs/agents/instance-bootstrap.md` 里的 link 名表由
 * `test/guards/instance-bootstrap.guard.test.ts` 与本文件的 `BOOTSTRAP_SPEC` 逐项对拍——
 * 任一侧漂移（少一个 `Blocked By` / 给 `Related` 补 opposite）都会当场判红。
 * 真实抓取的旁证快照在 `test/support/instance-bootstrap-snapshot.json`（同一守卫消费）。
 */

/** 本清单钉死的规格：link 名（stock 2 个 + 实例自定义 `Blocks` / `Blocked By`）。 */
export const BOOTSTRAP_SPEC = Object.freeze({
	// 5 项**精确集合**。`Related` 补 opposite 会让它变 6 项 ⇒ 这条同时是
	// 「Related 不得补 opposite」（#97 否定项）的机器判据。
	linkNames: Object.freeze(["Sub Issues", "Parent Issue", "Related", "Blocks", "Blocked By"]),
});

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = (v) => {
	try {
		return JSON.stringify(v);
	} catch {
		return String(v);
	}
};

/**
 * 断言一份快照。**恒产生 3 行**（缺字段时对应轴照样报 FAIL，而不是静默跳过——
 * 否则「字段整个没了」会退化成「没有断言要跑」的假绿）。
 *
 * @param {{links?: unknown, setting?: unknown}} snapshot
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
	const setting = snap.setting && typeof snap.setting === "object" ? snap.setting : {};
	const linkNames = Array.isArray(snap.links) ? snap.links : [];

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
