/**
 * 探针（负控）：整份文件零 Direct 构造 ⇒ 结算必须放行（退出码 0）。
 *
 * 它防的是"探针装置本身恒红"——若没有这条，另外三条"必须红"的证明就可能是
 * 装置坏掉造成的假红。
 */
import { describe, expect, it } from "vitest";

describe("probe: 零构造", () => {
	it("什么都不构造", () => {
		expect(1 + 1).toBe(2);
	});
});
