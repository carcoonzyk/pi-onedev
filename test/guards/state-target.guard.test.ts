/**
 * 守卫：状态目标的**纯函数面**（pi-onedev#156）—— 别名解析 / closed 守卫 / 候选构造 /
 * start 目标解析 / config 形状校验。全部**零 HTTP**（REST 面在
 * `state-transition-target.guard.test.ts`）。
 *
 * ---------------------------------------------------------------------------
 * 为什么要单独立一条守卫（而不是让 HTTP 轴兼职）
 * ---------------------------------------------------------------------------
 * 这五个函数是"哪些状态名允许被写"的**唯一判据源**。它们的失效形态全部是静默的：
 *   - 别名表被读成 `{}` ⇒ `targetState:"inProgress"` 原样透传成一次 406（看起来像实例不支持）；
 *   - closed 守卫被删 ⇒ 多出一个关单入口，Map Guard 从此可被绕过（`closeIssue` 是唯一挂守护的路径）；
 *   - 候选集掺回 stock 四态 ⇒ agent 拿着 `Released`/`Discarded` 这些本实例不存在的名字重试；
 *   - `states.inProgress` 缺失时回落成硬编码名 ⇒ ticket §6 的"全走 config"当场作废。
 * 故每条轴都钉**精确值/精确异常**，并配一条"把机制抽掉会变成什么"的反证（变异形态）。
 */

import { describe, expect, it } from "vitest";

import { readStateConfig } from "../../dist/config.js";
import {
	START_ALIAS_KEY,
	assertCommentRequiresTarget,
	assertNotClosedTarget,
	dedupeStateNames,
	isClosedTarget,
	resolveStartState,
	resolveStateAlias,
	resolveTransitionTarget,
	stateCandidatesFrom,
} from "../../dist/issues/state-target.js";

const ALIASES = { inProgress: "In Progress", inReview: "In Review" };
const CFG = {
	closedStates: ["Closed", "Discarded"],
	reopenState: "Open",
	stateAliases: ALIASES,
};

/** 断言抛出的是 VALIDATION 信封（不是别的失败形态）。 */
function expectValidation(fn: () => unknown): { message: string; hint?: string } {
	try {
		fn();
	} catch (err) {
		const e = err as { code?: string; message?: string; hint?: string };
		expect(e.code, `code 不是 VALIDATION：${String(e.code)}`).toBe("VALIDATION");
		return { message: String(e.message), hint: e.hint };
	}
	throw new Error("期望抛出 VALIDATION，但没有抛（守卫缺失形态）");
}

describe("guard: 别名解析（#156 轴 T2 的纯函数面）", () => {
	it("命中别名 ⇒ 映射真名；键与输入都大小写/空白不敏感", () => {
		expect(resolveStateAlias("inProgress", ALIASES)).toBe("In Progress");
		expect(resolveStateAlias("  INPROGRESS ", ALIASES)).toBe("In Progress");
		expect(resolveStateAlias("inreview", ALIASES)).toBe("In Review");
	});

	it("未命中原样透传（真名不被改写，交给服务端说话）", () => {
		expect(resolveStateAlias("In Progress", ALIASES)).toBe("In Progress");
		expect(resolveStateAlias("  Blocked  ", ALIASES)).toBe("Blocked");
	});

	it("🔴 变异反证：别名表被抽空 ⇒ 同一输入原样透传（证明映射来自表，不是硬编码）", () => {
		// 这就是"把别名解析改成直传"的变异形态：只有空表时才与正确实现同形。
		expect(resolveStateAlias("inProgress", {})).toBe("inProgress");
	});

	it("空串 ⇒ VALIDATION（零状态可切不等于‘切到当前态’）", () => {
		const e = expectValidation(() => resolveStateAlias("   ", ALIASES));
		expect(e.message).toContain("targetState");
	});
});

describe("guard: closed 守卫（#156 轴 T4 的纯函数面）", () => {
	it("isClosedTarget 大小写/空白不敏感，且只认真实 closedStates", () => {
		expect(isClosedTarget("Closed", CFG.closedStates)).toBe(true);
		expect(isClosedTarget(" closed ", CFG.closedStates)).toBe(true);
		expect(isClosedTarget("Discarded", CFG.closedStates)).toBe(true);
		expect(isClosedTarget("In Review", CFG.closedStates)).toBe(false);
		expect(isClosedTarget("", CFG.closedStates)).toBe(false);
	});

	it("终态目标 ⇒ VALIDATION，hint 指路 close（关单唯一入口）并点名全部 closedStates", () => {
		const e = expectValidation(() => assertNotClosedTarget("closed", CFG.closedStates));
		expect(e.message).toContain("targetState");
		expect(e.hint).toContain('action:"close"');
		expect(e.hint).toContain("Closed、Discarded");
	});

	it("非终态 ⇒ 放行（证明它不是恒抛）", () => {
		expect(() => assertNotClosedTarget("In Review", CFG.closedStates)).not.toThrow();
	});

	it("🔴 变异反证：closedStates 换成空数组 ⇒ 同一目标不再被拦（守卫由数据定义，不是硬编码字面量）", () => {
		expect(isClosedTarget("Closed", [])).toBe(false);
		expect(() => assertNotClosedTarget("Closed", [])).not.toThrow();
	});

	it("别名解析发生在守卫**之前**：别名映射到终态同样被拦", () => {
		const aliases = { done: "Closed" };
		const e = expectValidation(() =>
			resolveTransitionTarget("done", { ...CFG, stateAliases: aliases })
		);
		expect(e.hint).toContain('action:"close"');
	});
});

describe("guard: resolveTransitionTarget（别名 + 守卫的单入口）", () => {
	it("别名 ⇒ wire 真名（别名永不落到 HTTP 体上）", () => {
		expect(resolveTransitionTarget("inReview", CFG)).toBe("In Review");
		expect(resolveTransitionTarget("In Review", CFG)).toBe("In Review");
	});

	it("终态（含真名大小写变体）一律拒绝", () => {
		expectValidation(() => resolveTransitionTarget("Closed", CFG));
		expectValidation(() => resolveTransitionTarget("DISCARDED", CFG));
	});
});

describe("guard: 406 候选集（#156 轴 T6 的纯函数面）", () => {
	it("候选 = 别名表取值 + closedStates + reopenState，顺序稳定", () => {
		expect(stateCandidatesFrom(CFG)).toEqual([
			"In Progress",
			"In Review",
			"Closed",
			"Discarded",
			"Open",
		]);
	});

	it("🔴 负控：stock 四态不得出现在候选里（Released/Discarded 只在本实例真配置时才算候选）", () => {
		const candidates = stateCandidatesFrom({
			closedStates: ["Closed"],
			reopenState: "Open",
			stateAliases: ALIASES,
		});
		expect(candidates).toEqual(["In Progress", "In Review", "Closed", "Open"]);
		expect(candidates).not.toContain("Released");
		expect(candidates).not.toContain("Discarded");
	});

	it("大小写不敏感去重，保留首次出现的写法", () => {
		expect(
			stateCandidatesFrom({
				closedStates: ["In Review", "Closed"],
				reopenState: "Open",
				stateAliases: { a: "in review", b: "Closed" },
			})
		).toEqual(["in review", "Closed", "Open"]);
	});

	it("空配置 ⇒ 只有默认 closed/reopen（不与空集恒真混淆）", () => {
		expect(stateCandidatesFrom({ closedStates: ["Closed"], reopenState: "Open" })).toEqual([
			"Closed",
			"Open",
		]);
	});
});

describe("guard: claim start 的目标解析（#156 轴 T9 的纯函数面）", () => {
	it("读 config `states.inProgress`（别名键大小写不敏感）", () => {
		expect(START_ALIAS_KEY).toBe("inProgress");
		expect(resolveStartState(CFG)).toBe("In Progress");
		expect(resolveStartState({ ...CFG, stateAliases: { InProgress: "In Progress" } })).toBe(
			"In Progress"
		);
	});

	it("未配置 ⇒ VALIDATION 点名 states.inProgress（不回落硬编码名）", () => {
		const e = expectValidation(() =>
			resolveStartState({ closedStates: ["Closed"], reopenState: "Open", stateAliases: {} })
		);
		expect(e.message).toContain("states.inProgress");
		expect(e.hint).toContain('"states"');
	});

	it("start 目标被配成终态 ⇒ 走同一道 closed 守卫", () => {
		expectValidation(() =>
			resolveStartState({
				closedStates: ["Done"],
				reopenState: "Open",
				stateAliases: { inProgress: "Done" },
			})
		);
	});
});

describe("guard: comment 只能随流转投递（#156 轴 T5 的纯函数面）", () => {
	it("孤立 comment ⇒ VALIDATION", () => {
		const e = expectValidation(() => assertCommentRequiresTarget("只是评论"));
		expect(e.message).toContain("comment");
		expect(e.hint).toContain("onedev_comment");
	});

	it("comment + targetState ⇒ 放行；无 comment ⇒ 放行（证明不是恒抛）", () => {
		expect(() => assertCommentRequiresTarget("留痕", "In Review")).not.toThrow();
		expect(() => assertCommentRequiresTarget(undefined, undefined)).not.toThrow();
		expect(() => assertCommentRequiresTarget(undefined, "In Review")).not.toThrow();
	});
});

describe("guard: dedupeStateNames（唯一去重实现）", () => {
	it("保序去重 + 丢非字符串/空串", () => {
		expect(dedupeStateNames(["A", " a ", "", 42, null, "B", "A"])).toEqual(["A", "B"]);
		expect(dedupeStateNames([])).toEqual([]);
	});
});

describe("guard: config `states` 形状校验（fail-fast，不静默读成 {}）", () => {
	it("合法表被 trim 后保留", () => {
		const cfg = readStateConfig({
			closedStates: ["Closed"],
			reopenState: "Open",
			states: { " inProgress ": " In Progress " },
		});
		expect(cfg.stateAliases).toEqual({ inProgress: "In Progress" });
	});

	it("缺省 ⇒ 空表", () => {
		expect(readStateConfig({ closedStates: ["Closed"], reopenState: "Open" }).stateAliases).toEqual(
			{}
		);
	});

	it.each([
		['{"states":[]}', "数组不是别名表"],
		['{"states":"inProgress"}', "字符串不是别名表"],
		['{"states":{"inProgress":""}}', "空真名不可用"],
		['{"states":{"inProgress":3}}', "非字符串真名不可用"],
		['{"states":{"":"In Progress"}}', "空别名不可用"],
	])("🔴 非法形状 %s ⇒ 抛 /states/", (json) => {
		expect(() => readStateConfig(JSON.parse(json))).toThrow(/states/);
	});
});
