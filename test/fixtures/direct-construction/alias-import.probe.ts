/**
 * 探针（等价拼写 ①）：**别名 import** 后构造 Direct。
 *
 * 静态 census 需要认识 `DirectOneDevClient` 这个名字；这里它只以 `Alias` 出现，
 * 于是拼写判据失效。运行时计数不需要认识任何拼写：构造函数一定被执行。
 */
import { describe, expect, it } from "vitest";

import { DirectOneDevClient as Alias } from "../../../src/client.js";

describe("probe: 别名 import", () => {
	it("构造一次", () => {
		const constructed = new Alias({
			name: "probe",
			server: "http://127.0.0.1:1",
			token: "probe-placeholder",
		});
		expect(constructed.server).toBe("http://127.0.0.1:1");
	});
});
