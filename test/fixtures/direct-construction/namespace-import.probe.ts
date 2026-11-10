import { describe, expect, it } from "vitest";
/**
 * 探针（等价拼写 ②）：**命名空间 import**（`import * as m`）+ 属性访问构造。
 *
 * 没有 import 说明符直接点名类，也没有裸标识符调用点。
 */
import * as clientModule from "../../../src/client.js";

describe("probe: 命名空间 import", () => {
	it("构造一次", () => {
		const constructed = new clientModule.DirectOneDevClient({
			name: "probe",
			server: "http://127.0.0.1:2",
			token: "probe-placeholder",
		});
		expect(constructed.accountName).toBe("probe");
	});
});
