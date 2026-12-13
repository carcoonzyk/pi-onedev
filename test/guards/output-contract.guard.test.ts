/**
 * 守卫：**输出三点一致 + 错误码封闭**（pi-onedev#216 ③；判据 = `pi-onedev#206` resolution
 * 13562 §3）。
 *
 * ---------------------------------------------------------------------------
 * 三点是什么
 * ---------------------------------------------------------------------------
 * 一次工具调用只有**一份事实**，却有三个门面：
 *  - `content[0].text`（宿主转给模型的文本）；
 *  - `structuredContent`（codemode 脚本拿到的对象，`pi-app-drawer#20` 决策 3A）；
 *  - `outputSchema`（声明面：它承诺"我可能长成什么样"）。
 *
 * 三者**逐项比对**才叫一致。任选其一单独看都留了一个静默漂移口：
 *  - 只比 text ⟷ structuredContent：声明面可以永远不更新（模型看见的字段，脚本里没有）；
 *  - 只比声明面：值可能根本不符合声明（`additionalProperties:true` 会把谎吃掉）。
 *
 * 外加**返回码封闭**：任何返回的 `code` 必须 ∈ 声明集合（`UNKNOWN` 合法 ——
 * `classifyErrorCode` 是启发式映射，新错误落 `UNKNOWN` 是**允许**的答案）。封闭只保证
 * 「返回了没声明过的码」在 CI 立刻现形。
 *
 * ---------------------------------------------------------------------------
 * 反向断言（同一条契约的另一半）
 * ---------------------------------------------------------------------------
 * `BASE_OUTPUT_SCHEMA.additionalProperties` 与 `onedev_frontier` 的开放尾 **是故意的**
 * （载荷键按 action 变化，逐键枚举会立刻过期）。本票的三件事都不撬它，因此这里**显式反向
 * 断言**它仍是 `true` —— 否则下一轮"收紧契约"的改动会把它一起收紧，而没有任何人会发现。
 */
import { describe, expect, it } from "vitest";

import { classifyErrorCode } from "../../dist/errors.js";
import {
	DECLARED_ERROR_CODES,
	DECLARED_ERROR_CODES_ARE_EXHAUSTIVE,
	errorCodeFromStatus,
	isDeclaredErrorCode,
} from "../../dist/runtime/error-code.js";
import { OneDevError } from "../../dist/runtime/error.js";
import { BASE_OUTPUT_SCHEMA } from "../../dist/tool-runtime.js";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import {
	type FakeIssue,
	type FakeIssueServer,
	startFakeIssueServer,
} from "../support/fake-issue-server.js";
import { errorCodeLiterals, tsFilesUnder } from "../support/source-census.js";
import { collectToolExecutors, collectToolSurface } from "../support/tool-surface-snapshot.js";

const ENTRY = new URL("../../dist/index.js", import.meta.url).href;
const surface = await collectToolSurface(ENTRY);
const executors = await collectToolExecutors(ENTRY);

/** 基础信封的声明键（与 `src/errors.ts` 的 ErrorEnvelope + 裸文本兜底同源）。 */
const ENVELOPE_KEYS = ["code", "hint", "message", "status", "text"];

interface JsonSchema {
	type?: unknown;
	properties?: Record<string, unknown>;
	additionalProperties?: unknown;
}

function schemaOf(name: string): JsonSchema {
	const entry = surface.tools.find((t) => t.name === name);
	if (entry === undefined) throw new Error(`注册面里没有 ${name}`);
	if (entry.outputSchema === null) throw new Error(`${name} 未声明 outputSchema`);
	return entry.outputSchema as JsonSchema;
}

interface ToolResult {
	content: Array<{ type: string; text: string }>;
	details: unknown;
	structuredContent?: unknown;
}

/**
 * 探针：**纯零 HTTP** 的失败出口（未知参数 ⇒ 参数面守卫在 `makeClient` 之前就发 VALIDATION）。
 * 用它是因为它对**每一叶**都可达，不需要为八叶各起一个假上游。
 */
async function errorProbe(tool: string): Promise<{ text: string; structured: unknown }> {
	const execute = executors.get(tool);
	if (execute === undefined) throw new Error(`注册面里没有 ${tool}`);
	const res = (await execute("t", { definitelyNotAParam: 1 })) as ToolResult;
	const text = res.content[0]?.text ?? "";
	if (text.length === 0) throw new Error(`${tool} 的 content[0].text 为空`);
	return { text, structured: res.structuredContent };
}

/** 结构化出口的判定：对象原样，其余（数组/裸文本/非法 JSON）必须装进 `{text}`。 */
function decodeExpectation(text: string): unknown {
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: { text };
	} catch {
		return { text };
	}
}

// ---------------------------------------------------------------------------
// 轴1：三点一致（每叶，域 = 实际注册集合）
// ---------------------------------------------------------------------------

describe("轴1 · 三点一致：content[0].text ⟷ structuredContent ⟷ outputSchema（每叶）", () => {
	it("域非空（防空集恒真）", () => {
		expect(surface.tools.length).toBeGreaterThan(0);
	});

	for (const tool of surface.tools) {
		it(`${tool.name}：text 与 structuredContent 是同一份事实的两种呈现`, async () => {
			const { text, structured } = await errorProbe(tool.name);
			expect(
				structured,
				`${tool.name} 声明了 outputSchema 却没有填 structuredContent（codemode 会静默回落文本）`
			).toBeDefined();
			expect(structured).toEqual(decodeExpectation(text));
		});

		it(`${tool.name}：返回的每个键都被自己的 outputSchema 接受，且错误信封的键是声明的`, async () => {
			const { structured } = await errorProbe(tool.name);
			if (structured === null || typeof structured !== "object" || Array.isArray(structured)) {
				throw new Error(`${tool.name} 的 structuredContent 不是对象`);
			}
			const keys = Object.keys(structured as Record<string, unknown>);
			const schema = schemaOf(tool.name);
			const declared = new Set(Object.keys(schema.properties ?? {}));
			const openTail = schema.additionalProperties === true;
			const undeclared = keys.filter((k) => !declared.has(k));
			expect(
				undeclared,
				`${tool.name} 的 structuredContent 有声明面没覆盖的键（openTail=${String(openTail)}）：${undeclared.join(",")}`
			).toEqual([]);

			// 错误出口是**封闭形状**：status/code/message/hint 必须逐键在声明里（这四个键不是"载荷键"，
			// 不能拿 additionalProperties 搪塞 —— 声明面必须能表达错误信封）。
			const envelope = structured as Record<string, unknown>;
			if (envelope.status === "error") {
				const notDeclared = ["status", "code", "message"].filter((k) => !declared.has(k));
				expect(notDeclared, `${tool.name} 的 outputSchema 无法表达错误信封`).toEqual([]);
			}
		});
	}
});

// ---------------------------------------------------------------------------
// 轴2：成功载荷也过三点（用真 HTTP 的 `get` —— 本票 ① 改的正是这条投影）
// ---------------------------------------------------------------------------

describe("轴2 · 成功载荷的三点一致（onedev_issue get，真上游）", () => {
	const PROJECT = "demo/proj";
	const world: FakeIssue[] = [
		{ id: 201, number: 1, title: "t", state: "Open", projectPath: PROJECT },
	];

	it("text ⟷ structuredContent 逐值相等，且每个键都被声明面接受", async () => {
		const srv: FakeIssueServer = await startFakeIssueServer({ issues: world });
		installBusinessEnv({ server: srv.base });
		try {
			const execute = executors.get("onedev_issue");
			if (execute === undefined) throw new Error("注册面里没有 onedev_issue");
			const res = (await execute("t", {
				action: "get",
				ref: `${PROJECT}#1`,
			})) as ToolResult;
			const text = res.content[0]?.text ?? "";
			const structured = res.structuredContent as Record<string, unknown>;
			expect(structured).toEqual(decodeExpectation(text));
			// 成功载荷没有错误信封的键（不得把两族混装）
			expect(structured.status).toBeUndefined();
			expect(structured.code).toBeUndefined();
			// 成功载荷的**键集**由 openTail（additionalProperties:true）承接 —— 那是 #206 §3 的
			// 故意设计（载荷键按 action 变化）。真正要守住的是"声明面能表达两条出口"：
			const declared = new Set(Object.keys(schemaOf("onedev_issue").properties ?? {}));
			const envelopeKeys = ["text", "status", "code", "message", "hint"].filter(
				(k) => !declared.has(k)
			);
			expect(envelopeKeys, "声明面无法表达基础信封的某个键").toEqual([]);
		} finally {
			await srv.stop();
		}
	});
});

// ---------------------------------------------------------------------------
// 轴3：错误码封闭
// ---------------------------------------------------------------------------

describe("轴3 · 错误码封闭：返回的码必须 ∈ 声明集合（UNKNOWN 合法）", () => {
	it("声明集合是一份穷尽的枚举投影（编译期哨兵 + 逐成员可读）", () => {
		expect(DECLARED_ERROR_CODES_ARE_EXHAUSTIVE).toBe(true);
		expect([...DECLARED_ERROR_CODES].sort()).toEqual([
			"AUTH",
			"CANCELLED",
			"CONFLICT",
			"NOT_FOUND",
			"REF_AMBIGUOUS",
			"STATE_TRANSITION",
			"UNKNOWN",
			"UPSTREAM",
			"VALIDATION",
			"WIRE_HYGIENE",
		]);
		// UNKNOWN 在集合里（封闭**不禁止** UNKNOWN：classifyErrorCode 是启发式映射）。
		expect(isDeclaredErrorCode("UNKNOWN")).toBe(true);
	});

	it("每叶实际返回的码 ∈ 声明集合（域 = 实际注册集合，无 break）", async () => {
		const offenders: string[] = [];
		for (const tool of surface.tools) {
			const { structured } = await errorProbe(tool.name);
			const envelope = structured as Record<string, unknown> | null;
			if (envelope === null || typeof envelope !== "object") continue;
			if (envelope.status !== "error") continue;
			const code = envelope.code;
			if (typeof code !== "string") {
				offenders.push(`${tool.name}: 错误信封没有 code`);
			} else if (!isDeclaredErrorCode(code)) {
				offenders.push(`${tool.name}: ${code}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("HTTP 状态映射的全域扫掠（0…599 逐个）都落在声明集合内", () => {
		const offenders: string[] = [];
		for (let status = 0; status <= 599; status += 1) {
			const code = errorCodeFromStatus(status);
			if (!isDeclaredErrorCode(code)) offenders.push(`${status}→${code}`);
		}
		expect(offenders).toEqual([]);
	});

	it("classifyErrorCode 的病因面（显式码 / 状态映射 / 取消 / 未知抛出物）都落在声明集合内", () => {
		const samples: unknown[] = [
			...DECLARED_ERROR_CODES.map((code) => new OneDevError("x", undefined, true, { code })),
			new OneDevError("no-code-401", 401),
			new OneDevError("no-code-500", 500),
			new OneDevError("no-code-418", 418),
			new OneDevError("cancelled", undefined, true, {
				cause: { code: "CANCELLED", phase: "request", message: "aborted", attempts: 0 },
			}),
			new Error("bare"),
			"a string",
			{ weird: true },
		];
		const offenders = samples
			.map((sample) => classifyErrorCode(sample))
			.filter((code) => !isDeclaredErrorCode(code));
		expect(offenders).toEqual([]);
	});

	it("源码里的错误码字面量（OneDevError options / 内联错误信封）逐个 ∈ 声明集合", () => {
		const root = new URL("../../src", import.meta.url).pathname;
		const files = tsFilesUnder(root, { skip: ["node_modules", "dist", ".git"] });
		expect(files.length, "src 下没有扫到 .ts（扫描域为空会恒绿）").toBeGreaterThan(50);
		const literals = errorCodeLiterals(files);
		expect(literals.length, "census 没扫到任何错误码字面量（判据失效）").toBeGreaterThan(10);
		const offenders = literals
			.filter((hit) => !isDeclaredErrorCode(hit.value))
			.map((hit) => `${hit.rel}:${String(hit.line)} → ${hit.value}（${hit.form}）`);
		expect(offenders, "以下站点声明/返回了未声明的错误码").toEqual([]);
	});

	it("负控：未声明的码必须被判据拒绝（否则「封闭」只是装饰）", () => {
		expect(isDeclaredErrorCode("RATE_LIMITED")).toBe(false);
		expect(isDeclaredErrorCode("unknown")).toBe(false);
		expect(() => expect(isDeclaredErrorCode("UNKNOWN")).toBe(false)).toThrow();
	});
});

// ---------------------------------------------------------------------------
// 轴4：反向断言 —— `additionalProperties:true` 未被改动（故意保留的开放尾）
// ---------------------------------------------------------------------------

describe("轴4 · 反向断言：开放尾（additionalProperties:true）未被收紧", () => {
	it("BASE_OUTPUT_SCHEMA 仍是 object + additionalProperties:true，且键集仍是基础信封", () => {
		const base = BASE_OUTPUT_SCHEMA as unknown as JsonSchema;
		expect(base.type).toBe("object");
		expect(base.additionalProperties).toBe(true);
		expect(Object.keys(base.properties ?? {}).sort()).toEqual([...ENVELOPE_KEYS].sort());
	});

	it("每个注册工具的 outputSchema 仍保留 additionalProperties:true（含 frontier 的精确档）", () => {
		const tightened = surface.tools
			.filter((tool) => (tool.outputSchema as JsonSchema | null)?.additionalProperties !== true)
			.map((tool) => tool.name);
		expect(
			tightened,
			"这些工具的 outputSchema 被收紧了（载荷键按 action 变化，收紧即假约束）"
		).toEqual([]);
	});

	it("onedev_frontier 的 issues 行仍保留 additionalProperties:true（IssueBrief 行靠它）", () => {
		const ready = schemaOf("onedev_frontier");
		const issues = (ready.properties as Record<string, { items?: JsonSchema }> | undefined)?.issues;
		expect(issues?.items?.additionalProperties).toBe(true);
	});
});
