/**
 * 探针（等价拼写 ③）：**动态 import + 元素访问**构造。
 *
 * 连静态 import 都不存在：类只出现在运行时的模块对象上。
 */
import { describe, expect, it } from "vitest";

describe("probe: 动态 import", () => {
	it("构造一次", async () => {
		const mod = (await import("../../../src/client.js")) as {
			DirectOneDevClient: new (account: { name: string; server: string; token: string }) => {
				server: string;
			};
		};
		// 元素访问 + 变量键：`new …` 旁边根本不出现类名字面量（拼写判据在这里必然失效）。
		const key = "DirectOneDevClient";
		const ctor = mod[key];
		const constructed = new ctor({
			name: "probe",
			server: "http://127.0.0.1:3",
			token: "probe-placeholder",
		});
		expect(constructed.server).toBe("http://127.0.0.1:3");
	});
});
