/**
 * 守卫：config 阶段的结构化病因生产者（pi-onedev#171 轮 2，修轮 1 的 P2-1）。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * `src/runtime/failure.ts` 的 phase 文档把 `config` 写成「配置/构造（URL 非法等），零网络」，
 * 但轮 1 的构造器抛的是**裸 `new Error`**——`CONFIG_INVALID` 一个生产者都没有。
 * 一个只有文档、没有生产者的分类码比没有更坏：W6 doctor 会去分支 `code === "CONFIG_INVALID"`
 * 而永远走不到，用户看到的是"未知失败"。
 *
 * 修法口径：构造器改抛 `OneDevError` 并带 `{code:"CONFIG_INVALID", phase:"config"}`，
 * **报错文案逐字不变**（既有用户可见文案是契约的一部分），`attempts` 记 0（零网络）。
 *
 * 🔴 破坏性证明靶点：把构造器改回裸 `new Error`（或删掉 `cause:` 传参），
 * 本文件第一组用例会红在 `expect(err.cause?.code)` 那一行。
 */
import { describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../../src/client.js";
import { errorEnvelope } from "../../src/errors.js";
import { OneDevError } from "../../src/runtime/error.js";
import type { ResolvedAccount } from "../../src/types.js";

function account(server: string): ResolvedAccount {
	return { name: "config-probe", server, token: "w1-config-token-0123456789" };
}

/** 抓构造器的抛出物（不构造出客户端本身，只验错误形状）。 */
function constructError(server: string): OneDevError {
	try {
		new DirectOneDevClient(account(server));
	} catch (err) {
		expect(err).toBeInstanceOf(OneDevError);
		return err as OneDevError;
	}
	throw new Error("expected the constructor to throw, but it built a client");
}

describe("guard: config 阶段病因（pi-onedev#171 轮 2 / P2-1）", () => {
	it("URL 非法（空串 / 非 URL）⇒ CONFIG_INVALID / config / attempts=0，文案逐字不变", () => {
		for (const server of ["", "not a url"]) {
			const err = constructError(server);
			expect(err.message, `文案变了：${JSON.stringify(server)}`).toBe(
				'pi-onedev: account "config-probe" has an invalid server URL'
			);
			expect(err.cause?.code).toBe("CONFIG_INVALID");
			expect(err.cause?.phase).toBe("config");
			// 零网络：构造阶段一次请求都没发，不能记成一次尝试。
			expect(err.cause?.attempts).toBe(0);
			expect(err.cause?.message).toBe(err.message);
		}
	});

	it("非 http(s) 协议 ⇒ CONFIG_INVALID / config，文案逐字不变", () => {
		const err = constructError("ftp://onedev.example");
		expect(err.message).toBe(
			'pi-onedev: account "config-probe" server must be http(s), got "ftp:"'
		);
		expect(err.cause?.code).toBe("CONFIG_INVALID");
		expect(err.cause?.phase).toBe("config");
		expect(err.cause?.attempts).toBe(0);
	});

	it("合法 http(s) 照常构造（收窄实现不得误伤正常路径）", () => {
		const cli = new DirectOneDevClient(account("http://127.0.0.1:9/base"));
		try {
			expect(cli.server).toBe("http://127.0.0.1:9/base");
		} finally {
			cli.dispose();
		}
	});

	it("信封形状不受影响：{status, code, message} 三键，cause 不进信封", () => {
		const err = constructError("");
		expect(errorEnvelope(err)).toEqual({
			status: "error",
			code: "UNKNOWN", // 无 HTTP 状态 ⇒ 顶层 code 不变（新增的是病因，不是信封字段）
			message: err.message,
		});
	});
});
