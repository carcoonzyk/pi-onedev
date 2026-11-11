/**
 * UDS 协议编解码（pi-onedev#172）：JSONL 帧、限额、白名单、二进制、会话键、结构化错误。
 *
 * 判据形态：
 *  - 往返：encode -> 字节流 -> FrameDecoder -> validate* 后逐字段相等；
 *  - 边界：多帧一包 / 一帧多包（逐字节喂，含多字节 UTF-8）；
 *  - 限额：文本帧 1 MiB、二进制解码 8 MiB、硬上限 12 MiB；超限一律 PROTOCOL_VIOLATION，
 *    且**边读边判**（超长单行在 pendingBytes 越过硬上限前就断，绝不无界缓冲）；
 *  - 白名单：完整 URL / 协议相对 URL / .. 越界 / Authorization 头 / 未知 op / 未知 major；
 *  - 秘密：账号描述无 token 字段，错误序列化不回显 body / 头值。
 */
import { describe, expect, it } from "vitest";
import { accountSessionKey, describeAccount } from "../src/protocol/account.js";
import { decodeBase64Binary, encodeBase64Binary } from "../src/protocol/binary.js";
import { type StructuredError, errorFromWire, serializeError } from "../src/protocol/errors.js";
import {
	FrameDecoder,
	assertFrameSize,
	decodeFrameLine,
	encodeFrame,
} from "../src/protocol/frame.js";
import {
	MAX_BINARY_BYTES,
	MAX_BINARY_FRAME_BYTES,
	MAX_TEXT_FRAME_BYTES,
	defaultLimits,
} from "../src/protocol/limits.js";
import { validateRequestFrame, validateResponseFrame } from "../src/protocol/validate.js";
import { OneDevError } from "../src/runtime/error.js";
import type { FailureCauseCode } from "../src/runtime/failure.js";
import { ACCOUNT, causeOf, requestFrame } from "./support/uds-fixtures.js";

/** 抓一次 throw 并按结构化病因断言（错误一律 OneDevError + cause）。 */
function thrown(fn: () => unknown): OneDevError {
	try {
		fn();
	} catch (err) {
		if (err instanceof OneDevError) return err;
		throw err;
	}
	throw new Error("期望抛出 OneDevError，但调用成功返回");
}

describe("protocol: JSONL 帧编解码（pi-onedev#172）", () => {
	it("请求帧往返：encode -> decode -> validate 逐字段相等（account 无 token）", () => {
		const frame = requestFrame({ query: { offset: 0, count: 100 } });
		const line = encodeFrame(frame).toString("utf8").replace(/\n$/, "");
		const call = validateRequestFrame(decodeFrameLine(line));
		expect(call.op).toBe("request");
		if (call.op !== "request") throw new Error("op 收窄失败");
		expect(call.id).toBe("req-1");
		expect(call.account).toEqual(ACCOUNT);
		expect(call.spec).toEqual({ method: "GET", path: "/issues", query: { offset: 0, count: 100 } });
		expect(Object.keys(call.account).sort()).toEqual([
			"configPath",
			"credential",
			"login",
			"selection",
			"server",
		]);
	});

	it("响应帧往返：ok / 结构化错误 / fatal 三种形状", () => {
		const okLine = encodeFrame({ id: "r1", ok: true, result: { id: 7, name: "alice" } })
			.toString("utf8")
			.replace(/\n$/, "");
		const ok = validateResponseFrame(decodeFrameLine(okLine));
		expect(ok.ok).toBe(true);

		const errLine = encodeFrame({
			id: "r1",
			ok: false,
			error: { code: "HTTP_STATUS", message: "HTTP 404: nope", status: 404, hint: "检查路径" },
		})
			.toString("utf8")
			.replace(/\n$/, "");
		const bad = validateResponseFrame(decodeFrameLine(errLine));
		expect(bad.ok).toBe(false);
		if (bad.ok) throw new Error("ok 收窄失败");
		expect(bad.error).toEqual({
			code: "HTTP_STATUS",
			message: "HTTP 404: nope",
			status: 404,
			hint: "检查路径",
		});

		const fatal = validateResponseFrame({
			ok: false,
			fatal: true,
			error: { code: "PROTOCOL_VIOLATION", message: "frame too large" },
		});
		expect(fatal.ok).toBe(false);
		expect("fatal" in fatal && fatal.fatal).toBe(true);
	});

	it("多帧一包：一次 push 里粘了 3 个帧，逐帧完整返回", () => {
		const one = encodeFrame({ id: "a", ok: true, result: 1 });
		const two = encodeFrame({ id: "b", ok: true, result: 2 });
		const three = encodeFrame({ id: "c", ok: true, result: 3 });
		const decoder = new FrameDecoder();
		const lines = decoder.push(Buffer.concat([one, two, three]));
		expect(lines).toHaveLength(3);
		expect(lines.map((l) => (decodeFrameLine(l) as { id: string }).id)).toEqual(["a", "b", "c"]);
	});

	it("一帧多包：逐字节喂（含多字节 UTF-8 被切断）仍还原同一帧", () => {
		const body = "中文正文：拓扑拆解 with emoji ✅";
		const frame = requestFrame({ body });
		const wire = encodeFrame(frame);
		const decoder = new FrameDecoder();
		const lines: string[] = [];
		for (const byte of wire) lines.push(...decoder.push(Buffer.from([byte])));
		expect(lines).toHaveLength(1);
		const call = validateRequestFrame(decodeFrameLine(lines[0] as string));
		expect(call.op).toBe("request");
		if (call.op !== "request") throw new Error("op 收窄失败");
		expect(call.spec.body).toBe(body);
	});

	it("非法 JSON / 非对象帧一律 PROTOCOL_VIOLATION", () => {
		for (const line of ["{not json", "[1,2,3]", '"scalar"', "null", "42"]) {
			const err = thrown(() => decodeFrameLine(line));
			expect(causeOf(err)?.code, line).toBe("PROTOCOL_VIOLATION");
		}
	});
});

describe("protocol: 限额（1 MiB 文本 / 8 MiB 二进制解码 / 12 MiB 硬上限）", () => {
	it("文本帧超过 1 MiB ⇒ PROTOCOL_VIOLATION，并点名上限", () => {
		const frame = requestFrame({ body: "x".repeat(MAX_TEXT_FRAME_BYTES + 10) });
		const line = encodeFrame(frame).toString("utf8").replace(/\n$/, "");
		expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(MAX_TEXT_FRAME_BYTES);
		const err = thrown(() => assertFrameSize(line, decodeFrameLine(line), defaultLimits()));
		expect(causeOf(err)?.code).toBe("PROTOCOL_VIOLATION");
		expect(err.message).toContain(String(MAX_TEXT_FRAME_BYTES));
	});

	it("二进制帧允许越过 1 MiB（受 8 MiB 解码上限约束），证明限额不是一刀切", () => {
		const payload = Buffer.alloc(2 * 1024 * 1024, 0x41).toString("base64");
		const line = encodeFrame({ id: "r1", ok: true, result: { binaryBase64: payload } })
			.toString("utf8")
			.replace(/\n$/, "");
		expect(Buffer.byteLength(line, "utf8")).toBeGreaterThan(MAX_TEXT_FRAME_BYTES);
		expect(() => assertFrameSize(line, decodeFrameLine(line), defaultLimits())).not.toThrow();
	});

	it("🔴 超长单行边读边判：13 MiB 未换行输入在越过硬上限时立即断，pendingBytes 从不越界", () => {
		const decoder = new FrameDecoder();
		const chunk = Buffer.alloc(1024 * 1024, 0x78);
		let maxPending = 0;
		let threw: unknown;
		let fed = 0;
		for (let i = 0; i < 13; i += 1) {
			try {
				decoder.push(chunk);
				fed += chunk.length;
				maxPending = Math.max(maxPending, decoder.pendingBytes);
			} catch (err) {
				threw = err;
				break;
			}
		}
		expect(fed).toBeLessThanOrEqual(MAX_BINARY_FRAME_BYTES);
		expect(maxPending).toBeLessThanOrEqual(MAX_BINARY_FRAME_BYTES);
		expect(threw).toBeDefined();
		expect(causeOf(threw)?.code).toBe("PROTOCOL_VIOLATION");
	});

	it("base64 二进制：接近 8 MiB 的数据可往返；编码/解码两侧都拒超限", () => {
		const size = MAX_BINARY_BYTES - 3;
		const bytes = Buffer.alloc(size, 0x5a);
		const text = encodeBase64Binary(bytes, defaultLimits());
		const round = decodeBase64Binary(text, defaultLimits());
		expect(round.length).toBe(size);
		expect(round[0]).toBe(0x5a);
		expect(round[size - 1]).toBe(0x5a);

		const overEncoded = thrown(() =>
			encodeBase64Binary(Buffer.alloc(MAX_BINARY_BYTES + 1), defaultLimits())
		);
		expect(causeOf(overEncoded)?.code).toBe("PROTOCOL_VIOLATION");
		const overText = Buffer.alloc(MAX_BINARY_BYTES + 3, 0x11).toString("base64");
		const overDecoded = thrown(() => decodeBase64Binary(overText, defaultLimits()));
		expect(causeOf(overDecoded)?.code).toBe("PROTOCOL_VIOLATION");

		// 非法 base64（Buffer.from 会静默容忍，必须由显式判据拒绝）。
		expect(
			causeOf(thrown(() => decodeBase64Binary("!!!not-base64!!!", defaultLimits())))?.code
		).toBe("PROTOCOL_VIOLATION");
	});
});

describe("protocol: 入站白名单（拒绝任意完整 URL / Authorization 头 / 越界路径）", () => {
	const TABLE: Array<{ name: string; frame: Record<string, unknown>; code: FailureCauseCode }> = [
		{
			name: "完整 URL 冒充路径",
			frame: requestFrame({ path: "https://evil.test/~api/issues" }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "协议相对 URL（//host）",
			frame: requestFrame({ path: "//evil.test/issues" }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: ".. 越界路径",
			frame: requestFrame({ path: "/issues/../../administration" }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "调用方 Authorization 头",
			frame: requestFrame({ headers: { authorization: "Basic Zm9vOmJhcg==" } }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "payload 里的 authorization 字段",
			frame: requestFrame({ authorization: "Bearer leaked-secret-value" }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "未知 op",
			frame: requestFrame({}, { op: "shell.exec" }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "未知 protocol major",
			frame: requestFrame({}, { protocol: { major: 2, minor: 0 } }),
			code: "DAEMON_INCOMPATIBLE",
		},
		{
			name: "账号 server 带 userinfo",
			frame: requestFrame({ account: { ...ACCOUNT, server: "https://user:pw@evil.test" } }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "账号 server 非 http(s)",
			frame: requestFrame({ account: { ...ACCOUNT, server: "file:///etc/passwd" } }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "账号缺 login",
			frame: requestFrame({ account: { ...ACCOUNT, login: "" } }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "凭证类型未知",
			frame: requestFrame({ account: { ...ACCOUNT, credential: { kind: "password" } } }),
			code: "PROTOCOL_VIOLATION",
		},
		{
			name: "vaultKey 凭证缺 vaultKey",
			frame: requestFrame({ account: { ...ACCOUNT, credential: { kind: "vaultKey" } } }),
			code: "PROTOCOL_VIOLATION",
		},
	];

	it("表驱动：每一行都被点名拒绝，且病因码正确", () => {
		expect(TABLE.length).toBeGreaterThanOrEqual(12);
		for (const row of TABLE) {
			const err = thrown(() => validateRequestFrame(row.frame));
			expect(causeOf(err)?.code, row.name).toBe(row.code);
		}
	});

	it("拒绝信息不回显 body / 头值（脱敏是结构性的，不靠调用方 mask）", () => {
		const err = thrown(() =>
			validateRequestFrame(
				requestFrame({ headers: { authorization: "Basic c2VjcmV0LXRva2VuLTAxMjM0NTY3ODk=" } })
			)
		);
		expect(err.message).not.toContain("c2VjcmV0LXRva2VuLTAxMjM0NTY3ODk=");
		const bodyErr = thrown(() =>
			validateRequestFrame(
				requestFrame({ path: "https://evil.test/x", body: "token-abcdef012345" })
			)
		);
		expect(bodyErr.message).not.toContain("token-abcdef012345");
	});
});

describe("protocol: 规范化账号描述与会话键（决议 #167）", () => {
	const resolved = {
		name: "work",
		server: "https://www.onedev.test",
		token: "secret-token-0123456789",
		login: "alice",
	};

	it("describeAccount 只产出无 token 描述（token 永不进入 UDS）", () => {
		const desc = describeAccount(resolved, {
			configPath: "/mnt/tmp/pi-onedev-w2-evidence/config.json",
			selection: { kind: "default" },
		});
		const text = JSON.stringify(desc);
		expect(text).not.toContain("secret-token-0123456789");
		expect(text).not.toContain('token":');
		expect(desc.credential).toEqual({ kind: "token" });
		expect(desc.selection).toEqual({ kind: "default", accountName: "work" });
		const envDesc = describeAccount(
			{ ...resolved, name: "env", token: "", vaultKey: "onedev:work" },
			{ configPath: "/c.json", selection: { kind: "env" } }
		);
		expect(envDesc.credential).toEqual({ kind: "vaultKey", vaultKey: "onedev:work" });
	});

	it("会话键稳定且对每个身份字段敏感（8 个变体两两不同）", () => {
		const base = describeAccount(resolved, {
			configPath: "/c.json",
			selection: { kind: "explicit" },
		});
		const key = accountSessionKey(base);
		expect(accountSessionKey({ ...base })).toBe(key);
		const variants = [
			{ ...base, configPath: "/other.json" },
			{ ...base, selection: { kind: "env" as const, accountName: "work" } },
			{ ...base, selection: { kind: "default" as const, accountName: "work" } },
			{ ...base, selection: { kind: "explicit" as const, accountName: "other" } },
			{ ...base, server: "https://other.test" },
			{ ...base, login: "bob" },
			{ ...base, credential: { kind: "vaultKey" as const, vaultKey: "k1" } },
			{ ...base, credential: { kind: "vaultKey" as const, vaultKey: "k2" } },
		];
		const keys = new Set([key, ...variants.map((v) => accountSessionKey(v))]);
		expect(keys.size).toBe(variants.length + 1);
		// 会话键不是身份字段的明文拼接（doctor 展示它也不能反推 login / 路径）。
		expect(key).not.toContain("alice");
		expect(key).not.toContain("c.json");
	});
});

describe("protocol: 结构化错误（{code,message,status?,hint?} 四键，不回显秘密）", () => {
	const secret = "fake-token-0123456789abcdef";
	const redact = (text: string) => text.split(secret).join("***");

	it("OneDevError -> wire body：四键上限 + 脱敏 + 病因码保留", () => {
		const err = new OneDevError(`HTTP 401: unauthorized for ${secret}`, 401, false, {
			code: "AUTH",
			hint: "检查 PAT",
			cause: {
				code: "HTTP_STATUS",
				phase: "response",
				message: `HTTP 401: unauthorized for ${secret}`,
				attempts: 1,
			},
		});
		const body = serializeError(err, redact);
		expect(Object.keys(body).sort()).toEqual(["code", "hint", "message", "status"]);
		expect(body.code).toBe("HTTP_STATUS");
		expect(body.status).toBe(401);
		expect(body.message).not.toContain(secret);
		expect(body.message).toContain("***");
	});

	it("wire body -> OneDevError：status / hint / 病因码逐项还原", () => {
		const back = errorFromWire({
			code: "DAEMON_DISCONNECTED",
			message: "daemon connection closed",
			hint: "重启 daemon",
		});
		expect(back).toBeInstanceOf(OneDevError);
		expect(causeOf(back)?.code).toBe("DAEMON_DISCONNECTED");
		expect(back.hint).toBe("重启 daemon");
		expect(back.status).toBeUndefined();

		const cancelled = errorFromWire({ code: "CANCELLED", message: "cancelled" });
		expect(causeOf(cancelled)?.code).toBe("CANCELLED");
	});

	it("🔴 状态→code 只有一份判据：403 经 wire 仍是 AUTH（不是 UPSTREAM）", () => {
		// pi-onedev#181 轮 2：协议层曾自带一套状态映射（403→UPSTREAM、406/422→VALIDATION），
		// 与工具层的 errorCodeFromStatus（403→AUTH、406→STATE_TRANSITION）给出**两个答案**。
		// 两套答案长期被"业务层重建 OneDevError 时丢 code、信封只好按 status 重算"掩盖；
		// 一旦 code 跟着重建点走（本票修法），同一个失败就会因为"直连 / 经 daemon"给出不同的
		// 行动路线。判据钉在 wire→信封这一段：必须与工具层同源。
		expect(errorFromWire({ code: "HTTP_STATUS", message: "forbidden", status: 403 }).code).toBe(
			"AUTH"
		);
		expect(
			errorFromWire({ code: "HTTP_STATUS", message: "not acceptable", status: 406 }).code
		).toBe("STATE_TRANSITION");
		expect(errorFromWire({ code: "HTTP_STATUS", message: "conflict", status: 409 }).code).toBe(
			"CONFLICT"
		);
		expect(errorFromWire({ code: "HTTP_STATUS", message: "boom", status: 502 }).code).toBe(
			"UPSTREAM"
		);
		// 🔴 review r2 / P1-2：统一映射时**不得顺带改写既有分类**。旧协议映射里
		// 422→VALIDATION（服务端校验语义，如 count > MAX_PAGE_SIZE）与 408/429→UPSTREAM
		// （传输超时 / 限流）都是有意的答案；新实现把它们落进 default→UNKNOWN，等于让
		// "参数不合法"与"被限流"在信封上退化成"未知失败"。这三行是那个 delta 的绊线。
		expect(errorFromWire({ code: "HTTP_STATUS", message: "bad count", status: 422 }).code).toBe(
			"VALIDATION"
		);
		expect(errorFromWire({ code: "HTTP_STATUS", message: "timeout", status: 408 }).code).toBe(
			"UPSTREAM"
		);
		expect(errorFromWire({ code: "HTTP_STATUS", message: "slow down", status: 429 }).code).toBe(
			"UPSTREAM"
		);
		// 无 HTTP 状态的病因：失败在传输/运行时链路上 ⇒ UPSTREAM（不是 UNKNOWN）；病因仍可区分。
		expect(errorFromWire({ code: "DAEMON_DISCONNECTED", message: "x" }).code).toBe("UPSTREAM");
		// 取消优先：一个恰好带 403 的取消不能被改读成 AUTH。
		expect(errorFromWire({ code: "CANCELLED", message: "x", status: 403 }).code).toBe("CANCELLED");
	});

	it("非 OneDevError 的 handler 抛出品：塌缩为 UNKNOWN 且不泄漏内部结构", () => {
		const body = serializeError(new Error(`boom ${secret}`), redact);
		expect(body.code).toBe("UNKNOWN");
		expect(body.message).not.toContain(secret);
		expect(serializeError("weird", redact).code).toBe("UNKNOWN");
	});

	it("🔴 RUNTIME_BUSY 的 attempts 跨 wire 恒 0（背压拒绝不许被读成「上游打过一次」）", () => {
		// pi-onedev#174：`RUNTIME_BUSY ∈ ZERO_ATTEMPT` 的**唯一**依据就是 UDS 回穿这一段——
		// errorFromWire 的 attempts 由 ZERO_ATTEMPT 判据给出（不是写死 1）。删掉那条判据后本
		// 断言必红：跨 UDS 的背压拒绝会被 doctor 读成 attempts=1（本地背压冒充一次上游尝试）。
		const back = errorFromWire({ code: "RUNTIME_BUSY", message: "runtime busy: queue full" });
		expect(causeOf(back)?.code).toBe("RUNTIME_BUSY");
		expect(causeOf(back)?.phase).toBe("request");
		expect(causeOf(back)?.attempts).toBe(0);
		// 对照（证明不是「一律 0」的伪守卫）：真实响应类病因仍是 1 次尝试。
		expect(
			causeOf(errorFromWire({ code: "HTTP_STATUS", message: "x", status: 503 }))?.attempts
		).toBe(1);
	});

	it("新增病因码两两不同，且与既有 CANCELLED 可分（决议 #168）", () => {
		const codes: FailureCauseCode[] = [
			"DAEMON_DISCONNECTED",
			"DAEMON_INCOMPATIBLE",
			"PROTOCOL_VIOLATION",
			"RUNTIME_BUSY",
			"CANCELLED",
		];
		expect(new Set(codes).size).toBe(codes.length);
		expect(codes).toContain("CANCELLED");
	});

	it("🔴 原型链病因码必须塌缩为 UNKNOWN（pi-onedev#172 轮 2 / P2-1）", () => {
		// 病史：`code in PHASE_OF` 会命中 Object.prototype 的成员 ⇒ cause.code 变成 "toString"
		// （非 FailureCauseCode 成员），cause.phase 变成**函数**（Object.prototype.toString），
		// W6 doctor 按 phase 分支会静默落空。判据必须是「自有属性」而不是「in」。
		const poisoned: string[] = [
			"toString",
			"constructor",
			"valueOf",
			"__proto__",
			"hasOwnProperty",
			"isPrototypeOf",
		];
		for (const code of poisoned) {
			const wireCode = code as StructuredError["code"];
			const back = errorFromWire({ code: wireCode, message: "x" });
			expect(causeOf(back)?.code, code).toBe("UNKNOWN");
			expect(typeof causeOf(back)?.phase, code).toBe("string");
			expect(causeOf(back)?.phase, code).toBe("connect");
		}
		// 负控：合法码照常还原（不是"一律塌缩成 UNKNOWN"的伪守卫）。
		expect(causeOf(errorFromWire({ code: "DAEMON_DISCONNECTED", message: "x" }))?.code).toBe(
			"DAEMON_DISCONNECTED"
		);
		// 入站校验同判：非法码在 validateResponseFrame 就塌缩，不会进 OneDevError。
		const frame = validateResponseFrame({
			id: "r1",
			ok: false,
			error: { code: "toString", message: "x" },
		});
		expect(frame.ok).toBe(false);
		if (frame.ok) throw new Error("ok 收窄失败");
		expect(frame.error.code).toBe("UNKNOWN");
		expect(causeOf(errorFromWire(frame.error))?.code).toBe("UNKNOWN");
	});
});
