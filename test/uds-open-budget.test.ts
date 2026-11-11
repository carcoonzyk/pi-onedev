/**
 * 建链预算（pi-onedev#180 / r2 P1-1 + P2-1）：`armOpenBudget` 是预算的**唯一**接线点。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * r2 的 `open()` 在 `finally` 里 `clearTimeout(timer)`，但删掉这一行之后 20 条用例里
 * 19 条仍然绿（唯一红点是 silent-close 夹具的 30s 恰好超过守卫的 15s 预算，且归因错位）。
 * 机理是**判据阈值**：EXIT_BUDGET_MS(15s) > DEFAULT_OPEN_TIMEOUT_MS(10s)，所以"定时器还钉在
 * 已握手的连接上"这件事在退出耗时上看不见。真实后果有两层，本文件直接判第二层：
 *   ① 宿主事件循环多挂 10s（由 client-exit 守卫的 3s 退出预算判）；
 *   ② 10s 后回调以 CONNECT_TIMEOUT **打死一条健康的连接**（跨预算的在途请求被误判建链超时）。
 *
 * 判据口径：预算是一个**纯对象**（不做 IO、不碰 socket），于是可以用假时钟把"默认 10s"
 * 逐毫秒钉住 —— 这同时是 P2-1 要的默认值判据（旧代码把默认值藏在模块私有常量里，三个用例
 * 全是显式覆盖 ⇒ 改成 600000 也全绿）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_OPEN_TIMEOUT_MS, armOpenBudget } from "../src/uds/open-budget.js";

interface Probe {
	timeouts: number[];
	aborts: number;
}

function probe(): Probe {
	return { timeouts: [], aborts: 0 };
}

/** 装一次预算：返回解除入口 + 观测账（账在外部，解除后仍可读）。 */
function arm(p: Probe, extra: { timeoutMs?: number; signal?: AbortSignal } = {}): () => void {
	return armOpenBudget({
		...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
		...(extra.signal === undefined ? {} : { signal: extra.signal }),
		onTimeout: (ms) => {
			p.timeouts.push(ms);
		},
		onAbort: () => {
			p.aborts += 1;
		},
	});
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("建链预算：默认值就是决策 #168 的 connect 10s（P2-1）", () => {
	it("DEFAULT_OPEN_TIMEOUT_MS === 10000", () => {
		expect(
			DEFAULT_OPEN_TIMEOUT_MS,
			"默认建链预算被悄悄改掉了：决策 #168 钉的是 connect 10s（宽松上界，不是期望值）"
		).toBe(10_000);
	});

	it("不传 timeoutMs ⇒ 真的按默认值计时：9999ms 不响、10000ms 响一次", () => {
		const p = probe();
		arm(p);
		// 🔴 推进量写**字面量**而不是常量：拿常量当期望值的话，把默认值改成 600000 这条用例会
		// 自我调整着继续绿（r2 P2-1 的形态就是"没有一个用例走默认路径"）。
		vi.advanceTimersByTime(9_999);
		expect(p.timeouts, "默认预算提前到点：还没到 10s 就以 CONNECT_TIMEOUT 收手").toEqual([]);
		vi.advanceTimersByTime(1);
		expect(p.timeouts, "默认预算没有生效：10s 到点也没有收手（等于没有预算）").toEqual([10_000]);
	});
});

describe("建链预算：显式覆盖与解除", () => {
	it("显式 timeoutMs 覆盖默认值（预算到点把**生效值**交给回调）", () => {
		const p = probe();
		arm(p, { timeoutMs: 250 });
		vi.advanceTimersByTime(249);
		expect(p.timeouts).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(p.timeouts).toEqual([250]);
	});

	it("dispose 解除计时器：之后推进再多也永远不响（握手完成后的唯一收手动作）", () => {
		const p = probe();
		const dispose = arm(p);
		dispose();
		vi.advanceTimersByTime(DEFAULT_OPEN_TIMEOUT_MS * 6);
		expect(
			p.timeouts,
			"dispose 之后预算仍然开火：定时器钉在已握手的连接上，到点会把健康连接按 CONNECT_TIMEOUT 打死"
		).toEqual([]);
	});

	it("dispose 幂等：重复调用不抛、不改变判定", () => {
		const p = probe();
		const dispose = arm(p, { timeoutMs: 100 });
		dispose();
		expect(() => dispose()).not.toThrow();
		vi.advanceTimersByTime(1000);
		expect(p.timeouts).toEqual([]);
	});

	it("dispose 摘掉 abort 监听：解除之后的作废不再回灌", () => {
		const p = probe();
		const controller = new AbortController();
		const dispose = arm(p, { signal: controller.signal });
		dispose();
		controller.abort();
		expect(
			p.aborts,
			"dispose 没有摘掉 abort 监听：已收手的建链尝试还在响应 close()（对已销毁连接重复 failAll）"
		).toBe(0);
	});

	it("解除之前的作废只回灌一次（once 语义，不重复结算）", () => {
		const p = probe();
		const controller = new AbortController();
		const dispose = arm(p, { signal: controller.signal });
		controller.abort();
		expect(p.aborts).toBe(1);
		controller.abort();
		expect(p.aborts).toBe(1);
		dispose();
	});
});
