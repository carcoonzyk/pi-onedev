/**
 * 探针（范围外，pi-onedev#175 轮 8）：**不在**受管业务清单里的文件构造 Direct ⇒ 必须放行。
 *
 * 它守的是轮 8 收窄后的那条不变量的另一面：结算范围就是业务清单本身，清单外的文件
 * （传输适配器 / 故障注入 / 进程内 store 用例 / 这条探针）**不需要任何豁免机制**。
 * 轮 7 的失败形态正是"用调用栈路径认定身份来豁免"——判据有豁免面就有冒充面。
 *
 * 在真 `test/setup.ts` 下跑本文件：账本记 1 次，但本文件不在 `BUSINESS_UDS_FILES` 里，
 * 于是结算放行 ⇒ vitest 退出码 0。若哪天有人把范围重新放大到"全部测试文件"，
 * 这条探针立刻变红（退出码 1）——那正是它存在的意义。
 */
import { describe, expect, it } from "vitest";

import { DirectOneDevClient as Alias } from "../../../src/client.js";

describe("probe: 范围外构造", () => {
	it("构造一次", () => {
		const constructed = new Alias({
			name: "probe",
			server: "http://127.0.0.1:4",
			token: "probe-placeholder",
		});
		expect(constructed.server).toBe("http://127.0.0.1:4");
	});
});
