/**
 * vNext F: tool-layer structured error envelope contract.
 *
 * Every registered tool funnels throws through errors.errorEnvelope so agents
 * can branch on the stable {status, code} pair and read {hint} without parsing
 * Chinese prose. This pins the EXACT envelope shape (snapshot-by-equality):
 * - OneDevError -> {status:"error", code, message} (+hint only when present)
 * - raw failure -> {status:"error", code:"UNKNOWN", message:"pi-onedev error: …"}
 * Plus the status->code mapping and throw-time-code precedence rules.
 */
import { describe, expect, it } from "vitest";
import { OneDevError } from "../src/client.js";
import { classifyErrorCode, errorCodeFromStatus, errorEnvelope } from "../src/errors.js";

describe("errorEnvelope shape (vNext F)", () => {
	it("maps HTTP status -> code; hint key is absent when not set (exact envelope)", () => {
		const env = errorEnvelope(new OneDevError("HTTP 404: nope", 404));
		expect(env).toEqual({ status: "error", code: "NOT_FOUND", message: "HTTP 404: nope" });
		expect("hint" in env).toBe(false);
	});

	it("carries a throw-time code and hint verbatim (exact envelope incl. hint)", () => {
		const env = errorEnvelope(
			new OneDevError("目标态被服务端拒绝", 406, true, {
				code: "STATE_TRANSITION",
				hint: "候选状态名：Open、Closed",
			})
		);
		expect(env).toEqual({
			status: "error",
			code: "STATE_TRANSITION",
			message: "目标态被服务端拒绝",
			hint: "候选状态名：Open、Closed",
		});
	});

	it("shapes raw Error failures as UNKNOWN with the pi-onedev prefix", () => {
		expect(errorEnvelope(new TypeError("fetch failed"))).toEqual({
			status: "error",
			code: "UNKNOWN",
			message: "pi-onedev error: fetch failed",
		});
	});

	it("stringifies non-Error throws into the same UNKNOWN envelope", () => {
		expect(errorEnvelope("boom")).toEqual({
			status: "error",
			code: "UNKNOWN",
			message: "pi-onedev error: boom",
		});
	});
});

describe("status/code resolution feeding the envelope", () => {
	it("errorCodeFromStatus covers the documented mapping", () => {
		expect(errorCodeFromStatus(401)).toBe("AUTH");
		// #73：403 是**授权失败**（端点存在、身份无权限），与 404（端点/资源不存在）
		// 是两条不同的行动路线（换账号 vs 换实例/版本）。旧实现把 403 落进 UNKNOWN，
		// 调用方无法区分「无权限」与「未知失败」。
		expect(errorCodeFromStatus(403)).toBe("AUTH");
		expect(errorCodeFromStatus(401)).toBe(errorCodeFromStatus(403));
		expect(errorCodeFromStatus(403)).not.toBe(errorCodeFromStatus(404));
		expect(errorCodeFromStatus(404)).toBe("NOT_FOUND");
		expect(errorCodeFromStatus(400)).toBe("VALIDATION");
		expect(errorCodeFromStatus(406)).toBe("STATE_TRANSITION");
		expect(errorCodeFromStatus(409)).toBe("CONFLICT");
		expect(errorCodeFromStatus(500)).toBe("UPSTREAM");
		expect(errorCodeFromStatus(502)).toBe("UPSTREAM");
		expect(errorCodeFromStatus(418)).toBe("UNKNOWN");
		expect(errorCodeFromStatus(undefined)).toBe("UNKNOWN");
	});

	it("🔴 因果病因 CANCELLED ⇒ 信封 code 也是 CANCELLED（pi-onedev#181）", () => {
		// 手写 OneDevError 的取消生产者（Direct me 订阅中止 / 池内排队取消）只带 cause，
		// 不带 code。它们过去落进 errorCodeFromStatus(undefined)=UNKNOWN，与 protocolError
		// 那条路径给出两个答案。信封是调用方唯一可分支的面，必须与病因面同源。
		const causeOnly = new OneDevError("request cancelled", undefined, false, {
			cause: { code: "CANCELLED", phase: "request", message: "request cancelled", attempts: 0 },
		});
		expect(classifyErrorCode(causeOnly)).toBe("CANCELLED");
		expect(errorEnvelope(causeOnly).code).toBe("CANCELLED");

		// 负控：不是"凡有 cause 就拿 cause 顶信封"——只有取消这一条被点名。
		const other = new OneDevError("boom", undefined, false, {
			cause: { code: "CONNECTION_RESET", phase: "request", message: "reset", attempts: 1 },
		});
		expect(classifyErrorCode(other)).toBe("UNKNOWN");
	});

	it("classifyErrorCode prefers the throw-time code over the status mapping", () => {
		expect(classifyErrorCode(new OneDevError("x", 500, false, { code: "REF_AMBIGUOUS" }))).toBe(
			"REF_AMBIGUOUS"
		);
		expect(classifyErrorCode(new OneDevError("x", 406))).toBe("STATE_TRANSITION"); // derived
		expect(classifyErrorCode(new OneDevError("x"))).toBe("UNKNOWN"); // no status at all
		expect(classifyErrorCode(new Error("plain"))).toBe("UNKNOWN"); // non-OneDev errors
	});
});
