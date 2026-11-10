/**
 * 守卫：传输故障分类表（pi-onedev#171；决议 #168「错误保留结构化 cause：code、phase、
 * 脱敏 message、attempts」）。
 *
 * ---------------------------------------------------------------------------
 * 为什么必须表驱动 + 必须有负控
 * ---------------------------------------------------------------------------
 * 分类器的失败形态不是"抛异常"，而是**悄悄塌缩**：把 `ENOTFOUND` 认成 `UNKNOWN`、
 * 把 phase 恒设成 `"request"`——代码照跑、测试照绿（只要没人逐条点名）。所以：
 *
 *   1. **逐项点名**：每一种真实 Node/undici 错误形态一行，断言 code **和** phase
 *      （只断言 code 会让"phase 恒 connect"这种缺陷漏网）；
 *   2. **负控**：裸 `TypeError("fetch failed")`（cause 链完全为空）也必须给出
 *      `phase:"connect"` + `code:"UNKNOWN"`——"不知道具体原因"不等于"没有病因"，
 *      否则 W6 doctor 又会把未知故障塌缩回一句 fetch failed；
 *   3. **结构契约**：每条病因恰好四键（code/phase/message/attempts），JSON 可序列化，
 *      code/phase 只能取自文档化的集合（拼错一个字母就红）。
 *
 * 🔴 破坏性证明靶点：把 `classifyTransportCause` 的 phase 恒设成 `"request"`，
 * 本文件第 1 组表驱动用例会红在**点名 phase 的断言行**上（不是 is_err 式模糊断言）。
 */
import { describe, expect, it } from "vitest";
import {
	type FailureCauseCode,
	type FailurePhase,
	classifyTransportCause,
} from "../../src/runtime/failure.js";

const LEGAL_PHASES: FailurePhase[] = [
	"config",
	"credential",
	"connect",
	"request",
	"response",
	"body",
	"decode",
];

const LEGAL_CODES: FailureCauseCode[] = [
	"CONFIG_INVALID",
	"CREDENTIAL_MISSING",
	"CREDENTIAL_LOCKED",
	"CREDENTIAL_UNAVAILABLE",
	"DNS_FAILURE",
	"CONNECT_TIMEOUT",
	"CONNECTION_REFUSED",
	"CONNECTION_RESET",
	"TLS_FAILURE",
	"HEADERS_TIMEOUT",
	"BODY_TIMEOUT",
	"CANCELLED",
	"HTTP_STATUS",
	"UNKNOWN",
];

/** 真实形态：Node 的 `SystemError` 带 `code` 字段。 */
function codedError(code: string, message = `connect ${code} 127.0.0.1:1`): Error {
	return Object.assign(new Error(message), { code });
}

/** 真实形态：fetch 的外壳错误，真因在 `cause` 里。 */
function fetchFailed(cause?: unknown): Error {
	const err = new TypeError("fetch failed");
	if (cause !== undefined) (err as { cause?: unknown }).cause = cause;
	return err;
}

/** 真实形态：undici 在多地址建连失败时抛 AggregateError（子错误在 `.errors`）。 */
function aggregate(errors: unknown[]): Error {
	return Object.assign(new AggregateError(errors, "all connections failed"), {});
}

function abortError(): Error {
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

interface Row {
	/** 用例名（红的时候直接点名是哪一种真实错误形态）。 */
	name: string;
	err: unknown;
	code: FailureCauseCode;
	phase: FailurePhase;
}

/** 逐项表：每行都是 Node/undici 的**真实**报错形态（实测口径见 runtime-failure.test.ts）。 */
const TABLE: Row[] = [
	{
		name: "getaddrinfo ENOTFOUND（域名不解析）",
		err: fetchFailed(codedError("ENOTFOUND", "getaddrinfo ENOTFOUND nope.invalid")),
		code: "DNS_FAILURE",
		phase: "connect",
	},
	{
		name: "EAI_AGAIN（DNS 临时失败）",
		err: fetchFailed(codedError("EAI_AGAIN", "getaddrinfo EAI_AGAIN nope.invalid")),
		code: "DNS_FAILURE",
		phase: "connect",
	},
	{
		name: "connect ECONNREFUSED（端口没监听）",
		err: fetchFailed(codedError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:45041")),
		code: "CONNECTION_REFUSED",
		phase: "connect",
	},
	{
		name: "AggregateError[ECONNREFUSED, ECONNREFUSED]（多地址建连全败）",
		err: fetchFailed(
			aggregate([
				codedError("ECONNREFUSED", "connect ECONNREFUSED ::1:1"),
				codedError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1"),
			])
		),
		code: "CONNECTION_REFUSED",
		phase: "connect",
	},
	{
		name: "UND_ERR_CONNECT_TIMEOUT（建连超时）",
		err: fetchFailed(codedError("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error")),
		code: "CONNECT_TIMEOUT",
		phase: "connect",
	},
	{
		name: "UND_ERR_HEADERS_TIMEOUT（等响应头超时）",
		err: fetchFailed(codedError("UND_ERR_HEADERS_TIMEOUT", "Headers Timeout Error")),
		code: "HEADERS_TIMEOUT",
		phase: "response",
	},
	{
		name: "UND_ERR_BODY_TIMEOUT（读体空闲超时）",
		err: fetchFailed(codedError("UND_ERR_BODY_TIMEOUT", "Body Timeout Error")),
		code: "BODY_TIMEOUT",
		phase: "body",
	},
	{
		name: "ECONNRESET（连接被重置）",
		err: fetchFailed(codedError("ECONNRESET", "read ECONNRESET")),
		code: "CONNECTION_RESET",
		phase: "request",
	},
	{
		name: "EPIPE（对端已关）",
		err: fetchFailed(codedError("EPIPE", "write EPIPE")),
		code: "CONNECTION_RESET",
		phase: "request",
	},
	{
		name: "CERT_HAS_EXPIRED（证书过期）",
		err: fetchFailed(codedError("CERT_HAS_EXPIRED", "certificate has expired")),
		code: "TLS_FAILURE",
		phase: "connect",
	},
	{
		name: "ERR_TLS_CERT_ALTNAME_INVALID（证书域名不匹配）",
		err: fetchFailed(codedError("ERR_TLS_CERT_ALTNAME_INVALID", "Hostname/IP does not match")),
		code: "TLS_FAILURE",
		phase: "connect",
	},
	{
		name: "AbortError（调用方取消）",
		err: fetchFailed(abortError()),
		code: "CANCELLED",
		phase: "request",
	},
	{
		name: "UND_ERR_ABORTED（undici 取消）",
		err: fetchFailed(codedError("UND_ERR_ABORTED", "Request aborted")),
		code: "CANCELLED",
		phase: "request",
	},
	{
		name: "两层 cause 链（wrap → ECONNREFUSED）",
		err: fetchFailed(
			Object.assign(new Error("socket layer"), { cause: codedError("ECONNREFUSED") })
		),
		code: "CONNECTION_REFUSED",
		phase: "connect",
	},
];

describe("guard: 传输故障分类表（pi-onedev#171）", () => {
	it("逐项表驱动：每种真实错误形态的 code 与 phase 都被点名（不是笼统 UNKNOWN）", () => {
		expect(TABLE.length).toBeGreaterThanOrEqual(13); // 表被掏空 ⇒ 红（防空集恒真）
		for (const row of TABLE) {
			const cause = classifyTransportCause(row.err);
			expect(cause, `未分类：${row.name}`).toBeDefined();
			expect(cause?.code, `code 错：${row.name}`).toBe(row.code);
			expect(cause?.phase, `phase 错：${row.name}`).toBe(row.phase);
			expect(cause?.attempts, `attempts 错：${row.name}`).toBe(1);
		}
	});

	it("🔴 负控：裸 `TypeError('fetch failed')`（cause 链为空）也必须给出 connect/UNKNOWN", () => {
		const cause = classifyTransportCause(new TypeError("fetch failed"));
		expect(cause).toBeDefined();
		expect(cause?.phase).toBe("connect");
		expect(cause?.code).toBe("UNKNOWN");
		expect(cause?.message).toBe("fetch failed");
		// 非 Error 的裸抛出品同样不许返回 undefined。
		expect(classifyTransportCause("boom")?.code).toBe("UNKNOWN");
	});

	it("结构契约：恰好四键 + JSON 可序列化 + code/phase 取自文档化集合", () => {
		for (const row of TABLE) {
			const cause = classifyTransportCause(row.err);
			expect(Object.keys(cause ?? {}).sort()).toEqual(["attempts", "code", "message", "phase"]);
			expect(LEGAL_PHASES).toContain(cause?.phase);
			expect(LEGAL_CODES).toContain(cause?.code);
			expect(cause?.message.length).toBeGreaterThan(0);
			expect(JSON.parse(JSON.stringify(cause))).toEqual(cause);
		}
	});

	it("message 取**最内层**真因（不是外壳的 fetch failed）", () => {
		const cause = classifyTransportCause(
			fetchFailed(codedError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:45041"))
		);
		expect(cause?.message).toBe("connect ECONNREFUSED 127.0.0.1:45041");
	});

	it("redact 生效：token 不出现在病因里（客户端传 mask）", () => {
		const token = "sup3r-secret-token-0123456789";
		const cause = classifyTransportCause(
			fetchFailed(codedError("ECONNREFUSED", `connect ECONNREFUSED with ${token}`)),
			{ redact: (text) => text.split(token).join("***") }
		);
		expect(cause?.message).toContain("***");
		expect(cause?.message).not.toContain(token);
	});

	it("attempts 是真实尝试次数（默认 1；W4 重试会传真实值）", () => {
		expect(classifyTransportCause(fetchFailed(codedError("ECONNREFUSED")))?.attempts).toBe(1);
		expect(
			classifyTransportCause(fetchFailed(codedError("ECONNREFUSED")), { attempts: 3 })?.attempts
		).toBe(3);
	});

	it("环形 cause 不会死循环（诊断本身不许成为故障源）", () => {
		const loop = new Error("loop");
		(loop as { cause?: unknown }).cause = loop;
		expect(classifyTransportCause(loop)?.code).toBe("UNKNOWN");
	});

	/**
	 * pi-onedev#171 轮 2 / P2-2：`AggregateError.errors` 的递归**必须**同样有界。
	 *
	 * 病史：轮 1 只给 `cause` 链加了 seen/深度上限，`pushNode` 对 `.errors` 是无界递归。
	 * 一个自引用的 AggregateError（`err.errors = [err]`，或两个对象互引）会让
	 * `MAX_CHAIN_DEPTH` 形同虚设并直接 `RangeError: Maximum call stack size exceeded`——
	 * 诊断代码自己成为故障源，而调用方本来就正在处理一个故障。
	 */
	it("🔴 自引用 AggregateError.errors 不会栈溢出（有界递归必须真的生效）", () => {
		const selfRef: AggregateError & { errors: unknown[] } = new AggregateError(
			[],
			"all connections failed"
		) as AggregateError & { errors: unknown[] };
		selfRef.errors = [selfRef, codedError("ECONNREFUSED")];

		// 不得抛 RangeError：必须终止并给出真实分类。
		const cause = classifyTransportCause(selfRef);
		expect(cause.code).toBe("CONNECTION_REFUSED");
		expect(cause.phase).toBe("connect");

		// 互引成环（a.errors=[b]，b.cause=a）同样必须终止。
		const a: AggregateError & { errors: unknown[] } = new AggregateError(
			[],
			"a"
		) as AggregateError & { errors: unknown[] };
		const b = Object.assign(new Error("b"), { cause: a });
		a.errors = [b];
		expect(classifyTransportCause(a)?.code).toBe("UNKNOWN");
	});

	/**
	 * pi-onedev#171 轮 3 / W-1：**宽度上限必须被真实断言**。
	 *
	 * 病史：轮 2 把这个用例写成「超宽 AggregateError 也被截断」，但只断言了 code/phase ——
	 * reviewer 的变异 M2 把 `MAX_CHAIN_NODES` 改成 `Number.POSITIVE_INFINITY` 后，
	 * 本文件 9/9 **仍然全绿**。用例名宣称的能力（截断）大于它真正断言的东西（分类正确），
	 * 这就是假守卫：性能硬化的上限被删掉，没有任何一行会红。
	 *
	 * 修法：给 5000 个子节点各包一层 Proxy，在测试侧数**生产代码的读取**（生产代码不为测试
	 * 新增任何导出）：
	 *   - `errors` 每展开一个节点**恰好读 1 次** ⇒ 它的计数就是「被展开的子节点数」，
	 *     即宽度上限的直接观测值（实测有界时 = 127，上限 128 被父节点占了 1 个名额）；
	 *   - 总读取次数再叠一道 8×MAX 的天花板（当前实现每个节点 7 次：`name`/`message`/
	 *     `code` 各被 `typeof` + 取值读 2 次，`errors` 1 次）。
	 * 无界实现两个数都会爆（5000 / 35000）⇒ 红在下面点名上限的两行。
	 */
	it("超宽 AggregateError 的宽度被真实截断（展开节点数有界，不是只断言不抛）", () => {
		const WIDE_CHILDREN = 5000;
		/** 与 `src/runtime/failure.ts` 的 `MAX_CHAIN_NODES` 同值：**上限就是这里的契约**。 */
		const MAX_CHAIN_NODES = 128;
		/** 每个节点最多 8 次属性读取（当前实现 7 次）；只用作总值天花板，不做精确钉值。 */
		const MAX_READS_PER_NODE = 8;

		let reads = 0;
		/** 被展开（`out.push` 之前读过 `.errors`）的节点数 = 宽度上限的直接观测值。 */
		let visited = 0;
		const counted = (inner: Error) =>
			new Proxy(inner, {
				get(target, prop, receiver) {
					if (prop === "name" || prop === "message" || prop === "code" || prop === "errors") {
						reads += 1;
						if (prop === "errors") visited += 1;
					}
					return Reflect.get(target, prop, receiver);
				},
			});

		const wide = aggregate(
			Array.from({ length: WIDE_CHILDREN }, (_, i) =>
				counted(codedError("ECONNRESET", `child ${i}`))
			)
		);
		const cause = classifyTransportCause(wide);
		expect(cause.code).toBe("CONNECTION_RESET");
		expect(cause.phase).toBe("request");
		// 非空：分类真的走完了（不允许靠"一个子节点都不读"来满足上限）。
		expect(visited).toBeGreaterThan(0);
		// 🔴 核心断言：展开的子节点数 ≤ MAX。把 MAX_CHAIN_NODES 改成 Infinity ⇒ 5000 ⇒ 这一行红。
		expect(visited).toBeLessThanOrEqual(MAX_CHAIN_NODES);
		// 总值天花板（同上，无界实现会读到 35000）。
		expect(reads).toBeLessThanOrEqual(MAX_READS_PER_NODE * MAX_CHAIN_NODES);
	});
});
