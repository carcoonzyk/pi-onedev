/**
 * 端点**探测**半边（pi-onedev#73）：把「这个实例到底能不能用这个端点」从
 * 「调用失败」里分离出来。
 *
 * ---------------------------------------------------------------------------
 * 存在理由（一手代码事实）
 * ---------------------------------------------------------------------------
 * OneDev 把**三种完全不同的世界**压在同一批 REST 端点后面：
 *   1. 端点不存在（实例版本不含该资源，或路径拼错）→ JAX-RS 404；
 *   2. 端点存在但**你这个身份没权限**（`/settings/issue` 需管理员、
 *      `POST /issues/{id}/own-estimated-time` 需 schedule 权限）→ 403；
 *   3. 端点存在、权限也有，但**当前实例/项目没启用这个能力**
 *      （时间跟踪 = 企业订阅 + 项目开关，`@SubscriptionRequired`）→ 406。
 * 三者在旧实现里只有一句话："请求失败"。于是 agent 无法区分「换个账号重试」
 * 与「这个实例永远不会有」——前者可行动，后者纯浪费轮次。
 *
 * 本模块只做一件事：**用一次真实请求把结论钉成一个封闭枚举**（{@link DIAGNOSES}），
 * 并保证 `403 ≠ 404`（无权限 ≠ 端点不存在）。它不是重试器，不做自动降级。
 * 「能力缺口（406）⇒ 不是失败」那半边在 ./capability.ts。
 */

import { type OneDevClient, OneDevError } from "./client.js";
/**
 * 诊断枚举（**封闭集合**，guard 测试钉死成员与语义）。
 * - `ok`          端点存在且返回了期望形状
 * - `auth`        401：凭据缺失/失效（能修）
 * - `forbidden`   403：端点**存在**，当前身份无权限（换账号/加角色可解）
 * - `not-found`   404：**端点不存在**或路径不符（实例版本/拼写问题，换账号无用）
 * - `unavailable` 406：端点存在且有权限，但实例未启用该能力（订阅/项目开关）
 * - `drift`       2xx 但形状不符：端点被别的东西接管/上游改契约
 * - `error`       5xx 或网络层失败
 */
export const DIAGNOSES = [
	"ok",
	"auth",
	"forbidden",
	"not-found",
	"unavailable",
	"drift",
	"error",
] as const;
export type Diagnosis = (typeof DIAGNOSES)[number];

/** 期望响应形状（`drift` 的判据轴）。 */
export type Expect = "json" | "array" | "object" | "text" | "number" | "any";

export interface ProbeSpec {
	/** 人类可读标签（如 "settings/issue"）。 */
	label: string;
	path: string;
	query?: Record<string, string | number | undefined>;
	expect?: Expect;
}

export interface ProbeResult {
	label: string;
	endpoint: string;
	diagnosis: Diagnosis;
	httpStatus: number | null;
	message: string | null;
}

/** 一次探测的完整产物：结论 + （形状对时的）原始值，避免同端点打两次。 */
export interface FetchOutcome {
	result: ProbeResult;
	value?: unknown;
}

/** HTTP 状态 → 诊断。`403` 与 `404` **必须**落在不同分支（#73 验收轴）。 */
export function diagnosisFromStatus(status: number): Diagnosis {
	if (status === 401) return "auth";
	if (status === 403) return "forbidden";
	if (status === 404) return "not-found";
	if (status === 406) return "unavailable";
	if (status >= 500) return "error";
	return "error";
}

/** 响应形状判据：形状不符即 `drift`（2xx 不等于契约成立）。 */
export function shapeMatches(value: unknown, expect: Expect): boolean {
	switch (expect) {
		case "any":
			return true;
		case "array":
			return Array.isArray(value);
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		case "text":
			return typeof value === "string";
		case "number":
			return typeof value === "number";
		case "json":
			return value !== null && value !== undefined;
		default:
			return true;
	}
}

function describeShape(value: unknown): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** 探测一个端点并保留原始值；**永不抛错**（结论落在 diagnosis 上，不在异常里）。 */
export async function fetchEndpoint(cli: OneDevClient, spec: ProbeSpec): Promise<FetchOutcome> {
	const expect = spec.expect ?? "json";
	const base = { label: spec.label, endpoint: spec.path };
	try {
		const value = await cli.get<unknown>(spec.path, spec.query);
		if (shapeMatches(value, expect)) {
			return { result: { ...base, diagnosis: "ok", httpStatus: 200, message: null }, value };
		}
		return {
			result: {
				...base,
				diagnosis: "drift",
				httpStatus: 200,
				message: `响应形状与契约不符：期望 ${expect}，实际 ${describeShape(value)}`,
			},
		};
	} catch (err) {
		const status = err instanceof OneDevError ? err.status : undefined;
		const message = err instanceof Error ? err.message : String(err);
		return {
			result: {
				...base,
				diagnosis: status === undefined ? "error" : diagnosisFromStatus(status),
				httpStatus: status ?? null,
				message: message.slice(0, 300),
			},
		};
	}
}

/** 探测一个端点；**永不抛错**。 */
export async function probeEndpoint(cli: OneDevClient, spec: ProbeSpec): Promise<ProbeResult> {
	return (await fetchEndpoint(cli, spec)).result;
}
