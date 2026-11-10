/**
 * 探针（testPath 缺失，pi-onedev#175 轮 9）：拿不到 testPath ⇒ 结算必须**判失败**。
 *
 * 它守的是 reviewer r8 的 W-1（`testpath-missing-fail-open`）：`test/setup.ts` 曾写
 * `expect.getState().testPath ?? "<no-test-path>"`，于是"不知道是哪个文件"落到清单外 ⇒ 放行。
 * 这正是 fail-open：结算声称通过，但它根本没有可归属的对象。
 *
 * 本探针在用例里把 testPath 清空（`expect.setState({ testPath: undefined })`），随后
 * afterEach 结算读到 undefined ⇒ 按 fail-closed 直接判失败。
 */
import { describe, expect, it } from "vitest";

describe("probe: testPath 缺失", () => {
	it("清空 testPath（结算随后必须 fail-closed）", () => {
		expect.setState({ testPath: undefined });
		expect(expect.getState().testPath).toBeUndefined();
	});
});
