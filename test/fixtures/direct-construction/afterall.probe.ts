/**
 * 探针（afterAll 构造，pi-onedev#175 轮 9）：在**自己的 afterAll** 里构造 Direct ⇒ 必须判红。
 *
 * 它守的是 reviewer r8 的 W-2（`afterall-construction-unsettled`）：结算只挂在
 * `afterEach` 上，而 `afterEach` 在整个文件的用例跑完后就不再执行 —— 于是 afterAll 里的
 * 构造既不进任何一次结算，也不被 drain，整套账本静默（业务文件在 afterAll 里退回直连也无人看见）。
 *
 * r9 在 `test/setup.ts` 加了**终局结算**（afterAll 里 drain 一次并断言）。本探针是它的
 * 判别用例：把那次终局结算删掉，本文件立刻变绿（退出码 0）。
 *
 * 本文件的 afterAll 注册在 setup 之后 ⇒ 按 vitest 的逆序语义**先于** setup 的 afterAll 执行，
 * 因此构造发生在终局结算读取之前。
 */
import { afterAll, describe, expect, it } from "vitest";

import { DirectOneDevClient as Alias } from "../../../src/client.js";

describe("probe: afterAll 构造", () => {
	it("用例阶段什么都不构造（把账留给 afterAll）", () => {
		expect(1 + 1).toBe(2);
	});
});

afterAll(() => {
	const constructed = new Alias({
		name: "probe-afterall",
		server: "http://127.0.0.1:8",
		token: "probe-placeholder",
	});
	if (!constructed.server.startsWith("http://")) throw new Error("构造失败");
});
