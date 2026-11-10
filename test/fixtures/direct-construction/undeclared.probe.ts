/**
 * 探针（未声明，pi-onedev#175 轮 9）：**不在任何清单里**的文件构造 Direct ⇒ 必须判红。
 *
 * 它复现的就是 reviewer r8 的 M-B（P2:managed-scope-fail-open）：r8 的范围只有
 * `BUSINESS_UDS_FILES`，于是**新增**一个测试文件构造真 Direct、不碰业务夹具 ⇒ 退出码 0，
 * 整套守卫静默。"业务用例悄悄退回直连"这个历史 blocker 形态在"不再经夹具"的前提下
 * 就没人看得见了。
 *
 * r9 的判据默认拒绝：任何构造 Direct 的测试文件，要么是受管业务文件（⇒ 红），要么在
 * `OUT_OF_SCOPE_DIRECT_FILES` 里显式声明并给理由（⇒ 绿）。本探针两者都不是 ⇒ 红。
 */
import { describe, expect, it } from "vitest";

import { DirectOneDevClient as Alias } from "../../../src/client.js";

describe("probe: 未声明构造", () => {
	it("构造一次", () => {
		const constructed = new Alias({
			name: "probe",
			server: "http://127.0.0.1:7",
			token: "probe-placeholder",
		});
		expect(constructed.server).toBe("http://127.0.0.1:7");
	});
});
