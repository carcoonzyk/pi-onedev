/**
 * 守卫：`dist/issues.js` 门面导出面**冻结**（pi-onedev#45；reviewer F3）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这个文件（这不是重复 14 个既有测试）
 * ---------------------------------------------------------------------------
 * `src/issues.ts` 拆分后是**逐名显式再导出**的门面，ADR §2.1 把"导出键集合逐字不变"
 * 写成了重构的核心论证。但全仓原有的 14 个测试对 `dist/issues.js` 都是**具名 import**
 * （用到才覆盖），对"多出来的键"**零感知**——把 `pathOfProjectId`（`src/issues/ref.ts`
 * 的内部协作者）补进再导出行，全仓门禁一声不响（变异 M10 实测 gate exit 0）。
 *
 * 与 knip 互补而非重叠：knip 抓**没人用的导出**，抓不到**过宽的再导出**
 * （`pathOfProjectId` 确有内部消费者，只是**不该出现在公开面上**）。
 *
 * 判据纪律：打在**真实模块命名空间的键集合**上（真 import 编译产物，非文本 grep）。
 * 两边都 `.sort()` 后做集合全等——排序**不是**放水：契约是"键**集合**不变"，
 * 导出键的枚举顺序从来不是本仓契约（真 ESM 规范里命名空间键按码位有序，但 vitest 的
 * SSR 转译并不保证该顺序，故不可拿它当判据）；**多一个键或少一个键都会红**。
 * 清单另立防空集恒真断言：清空成 `{}` 时 `keys=0 ≠ 23` 判红，不会退化成 `[] === []`。
 */
import { describe, expect, it } from "vitest";

import * as issues from "../../dist/issues.js";

/**
 * 拆分前（929 / 877 行时代）`dist/issues.js` 的**历史导出键集合**（值导出，23 个）。
 * 只有一种合法改动能碰它：有意变更公开契约并在 SPEC.md / CHANGELOG 记明。
 */
const FROZEN_ISSUES_EXPORT_KEYS = [
	"ONEDEV_MAX_PAGE_SIZE",
	"STOCK_ISSUE_STATES",
	"briefGlobalIssues",
	"clampPageLimit",
	"closeIssue",
	"createIssue",
	"createIssuesBatch",
	"customStateHintText",
	"getIssue",
	"getIssueFields",
	"isBatchTransitionFailure",
	"issueOpBrief",
	"issueScopeQuery",
	"listIssues",
	"listIssuesDetailed",
	"reopenIssue",
	"resolveIssue",
	"stateCandidateNames",
	"transitionIssue",
	"updateIssue",
	"updateIssueDescription",
	"updateIssueTitle",
	"updateIssuesBatch",
];

const frozenSorted = [...FROZEN_ISSUES_EXPORT_KEYS].sort();

describe("guard: issues 门面导出面冻结（pi-onedev#45）", () => {
	it("导出键集合与冻结清单全等（多一个 / 少一个 / 改名都判红）", () => {
		const actual = Object.keys(issues).sort();
		expect(actual).toEqual(frozenSorted);
		expect(actual).toHaveLength(FROZEN_ISSUES_EXPORT_KEYS.length);
	});

	it("冻结清单非空、恰好 23 项、无重复（防空集恒真 + 防清单本身被清空）", () => {
		const unique = new Set(FROZEN_ISSUES_EXPORT_KEYS).size;
		expect(FROZEN_ISSUES_EXPORT_KEYS.length).toBe(23);
		expect(unique).toBe(23);
		expect(FROZEN_ISSUES_EXPORT_KEYS).toContain("listIssuesDetailed");
	});

	it("🔴 反证：门面泄漏一个内部协作者（pathOfProjectId）时同一判据必须判红", () => {
		// 复刻变异 M10 的形状：再导出行多出 `pathOfProjectId` ⇒ 24 键。
		const leaked = { ...issues, pathOfProjectId: () => "internal-only" };
		const leakedSorted = Object.keys(leaked).sort();
		expect(leakedSorted).not.toEqual(frozenSorted);
		expect(leakedSorted).toHaveLength(24);
	});
});
