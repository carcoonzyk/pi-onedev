/**
 * 工具执行的**横切运行时**（pi-onedev#45 从 929 行的 `src/index.ts` 拆出）。
 *
 * 三件事，全部与"具体哪个工具"无关：
 * 1. `makeClient` —— **唯一**的客户端入口（pi-onedev#175）：经 `client-factory` 返回
 *    UDS 客户端（JIT daemon；凭证只在 daemon 侧解析）。**没有传输开关**（轮 6 删除了
 *    `PI_ONEDEV_TRANSPORT`）：工厂恒返回 UDS，Direct 只能显式 `new DirectOneDevClient(...)`。
 *    账号解析链（显式 account > PI_ONEDEV_TOKEN env > defaultAccount；token 优先于
 *    vaultKey，vaultKey 经 pi-vault-rust 现取即用、不落盘）在工厂与 daemon 会话侧。
 * 2. `run` —— 把任何 throw 统一转成 vNext 结构化错误信封 `{status,code,message,hint?}`
 *    （裸字符串会让调用方去 parse prose 才能分支），并把每个出口的文本**解码**成
 *    `structuredContent`（pi-onedev#200 / pi-app-drawer#20 决策 3A）：声明了 `outputSchema`
 *    的工具必须永远填它，否则 codemode 脚本会静默回落到“自己解析文本”。
 * 3. `stateConfig` —— 读 closedStates/reopenState（默认值 + 校验在 readStateConfig）。
 *    只在账号解析成功之后调用，故此处 config 必然可读。
 *
 * 参数 schema 的横切工厂在 ./tool-params.ts；各工具实现在 ./tools/*.ts。
 */

import { Type } from "typebox";

import { createClient } from "./client-factory.js";
import type { OneDevClient } from "./client.js";
import { type StateConfig, loadConfig, readStateConfig } from "./config.js";
import { errorEnvelope } from "./errors.js";
import { withCallSignal } from "./runtime/call-scope.js";
import { OneDevError } from "./runtime/error.js";

/**
 * JSON 值（自持定义，不引 `pi-ai` 的 `JsonValue`）：只需与宿主的结构**逐层兼容**，
 * 于是不必把第三方类型包成运行时依赖。
 */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

/**
 * 工具的**基础输出信封**（决策 3A 的“其余多动作工具”档）：多动作工具的成功载荷按 action
 * 变化，任何精确 schema 都是假的约束，于是只声明信封本身的真事实：
 *
 *  - 永远是**对象**（#28：顶层禁裸 anyOf/oneOf）；
 *  - 三条可出现的形状：载荷对象的字段、`{text}`（裸文本/数组载荷原文）、
 *    vNext 错误信封 `{status,code,message,hint?}`（字段名与 `errors.ts` 的 `ErrorEnvelope` 同源）。
 *
 * `additionalProperties: true` 是**故意的**：载荷键按 action 变化，逐键枚举会立刻过期。
 */
export const BASE_OUTPUT_PROPERTIES = {
	text: Type.Optional(
		Type.String({
			description: "非 JSON 载荷的原文（裸错误字符串 / 数组载荷一律装进这个键，避免输出不是对象）",
		})
	),
	status: Type.Optional(Type.String({ description: '错误信封：恒为 "error"（成功载荷不带该键）' })),
	code: Type.Optional(Type.String({ description: "错误信封：机器可分支的错误码" })),
	message: Type.Optional(Type.String({ description: "错误信封：面向人的成品文案" })),
	hint: Type.Optional(Type.String({ description: "错误信封：可选的行动指引" })),
} as const;

export const BASE_OUTPUT_SCHEMA = Type.Object(BASE_OUTPUT_PROPERTIES, {
	additionalProperties: true,
	description:
		"基础输出信封：成功时是载荷对象；裸文本/数组载荷装进 text；失败时是 {status,code,message,hint?} 错误信封",
});

/** AgentToolResult-shaped text result (SDK requires `details` present). */
export interface TextResult {
	content: [{ type: "text"; text: string }];
	details: unknown;
	/** 声明了 `outputSchema` 的工具**必须**填它（SDK 口径：codemode 脚本收到它而不是文本）。 */
	structuredContent: JsonValue;
}

function isJsonObject(value: unknown): value is { [key: string]: JsonValue } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 文本 → `structuredContent` 的唯一解码点（与工具文本**同一份事实**，不另算一遍）。
 * 对象载荷原样返回；数组 / 裸文本 / 非法 JSON 一律装进 `{text}`（见信封的不变量）。
 */
export function structuredContentOf(text: string): JsonValue {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { text };
	}
	return isJsonObject(parsed) ? (parsed as JsonValue) : { text };
}

function toolResult(text: string, details?: unknown): TextResult {
	return {
		content: [{ type: "text", text }],
		details: details ?? undefined,
		structuredContent: structuredContentOf(text),
	};
}

/**
 * 工具层唯一的客户端入口（pi-onedev#175）。
 *
 * `signal` 是工具 `execute(_id, params, signal)` 的第三形参：它被绑成**本客户端的调用作用域**，
 * 于是这个客户端之后的每一次 request/get/post/... 都携带它（决议 #168 §2 的全链取消）。
 */
export async function makeClient(
	account: string | undefined,
	signal?: AbortSignal
): Promise<OneDevClient> {
	return withCallSignal(await createClient(account), signal);
}

/** Run an op and convert any throw into the structured vNext error envelope. */
export async function run(fn: () => Promise<string>): Promise<TextResult> {
	try {
		return toolResult(await fn());
	} catch (err) {
		// F (vNext): unified structured exit — {status:"error", code, message, hint?}
		// instead of a bare string, so callers branch on code without parsing prose.
		//
		// pi-onedev#193：错误对象可携带**机器可读 details**（如评论两阶段写的 `applied` 三态）。
		// 它只拼在工具结果这一面——wire 四键信封 `{code,message,status?,hint?}` 是协议契约
		// （`test/protocol-codec.test.ts` 钉死键集合），不因某个业务站点而变宽。
		const envelope = errorEnvelope(err);
		const details = err instanceof OneDevError ? err.details : undefined;
		return toolResult(
			JSON.stringify(details === undefined ? envelope : { ...envelope, details }, null, 2),
			details
		);
	}
}

/**
 * F (vNext): read closedStates/reopenState/**states 别名表** from the active config
 * (defaults applied + validated in readStateConfig). Called AFTER account resolution
 * succeeded, so a readable config is guaranteed.
 */
export function stateConfig(): StateConfig {
	const { config } = loadConfig();
	return readStateConfig(config);
}
