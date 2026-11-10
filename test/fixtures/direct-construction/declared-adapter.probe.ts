/**
 * 探针（已声明的范围外适配器，pi-onedev#175 轮 9）：**在** `OUT_OF_SCOPE_DIRECT_FILES` 里
 * 声明的文件构造 Direct ⇒ 必须放行（退出码 0）。
 *
 * 它是 r9 默认拒绝判据的**负控对偶**：`undeclared.probe.ts` 证明"没声明就红"，
 * 本文件证明"声明了就绿"——两条一起才说明判据不是恒红、也不是恒绿。
 *
 * 轮 8 这里曾是"清单外一律放行"（fail-open）：reviewer M-B 实测一个新测试文件构造真 Direct、
 * 不碰夹具 ⇒ 退出码 0。r9 把默认值翻成拒绝，于是"范围外"不再等于"无人看守"，而是
 * "必须被显式声明并给出理由"。
 */
import { describe, expect, it } from "vitest";

import { DirectOneDevClient as Alias } from "../../../src/client.js";

describe("probe: 已声明的范围外适配器构造", () => {
	it("构造一次", () => {
		const constructed = new Alias({
			name: "probe",
			server: "http://127.0.0.1:4",
			token: "probe-placeholder",
		});
		expect(constructed.server).toBe("http://127.0.0.1:4");
	});
});
