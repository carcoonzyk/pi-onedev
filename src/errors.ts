/**
 * Foolproof error translation (Issue #4).
 * Keeps tool prompts cheap: all human-friendly messages live in code, not in
 * system prompts. Every OneDev raw error is mapped to a concise Chinese hint
 * with an actionable fix.
 */

import { OneDevError } from "./client.js";
import type { ErrorCode } from "./client.js";

/** Re-export the machine-readable classification so consumers import it from here (vNext contract). */
export type { ErrorCode } from "./client.js";

/**
 * vNext: map an HTTP status to its stable error code.
 * 401/403→AUTH、404→NOT_FOUND、400→VALIDATION、406→STATE_TRANSITION、409→CONFLICT、
 * ≥500→UPSTREAM、其余（含 undefined）→UNKNOWN。
 *
 * 为何 403 也归 AUTH（pi-onedev#73）：403 是**授权失败**（端点存在、身份没权限），
 * 与 404（端点/资源不存在）是两条完全不同的行动路线（换账号 vs 换实例）。旧实现把 403
 * 落进 UNKNOWN，调用方无法区分"无权限"与"未知失败"，只能重试——那是最贵的一种无知。
 * 枚举成员数：**十个**（pi-onedev#181 起）。第十个 `CANCELLED` 不是从 HTTP 状态映射来的
 * ——它只由"调用方取消"这一病因给出（见 `classifyErrorCode`），因此本函数的取值集合
 * 仍是原来的九个；把取消塞进状态映射只会伪造一个不存在的 HTTP 语义。
 */
export function errorCodeFromStatus(status: number | undefined): ErrorCode {
	switch (status) {
		case 401:
		case 403:
			return "AUTH";
		case 404:
			return "NOT_FOUND";
		case 400:
			return "VALIDATION";
		case 406:
			return "STATE_TRANSITION";
		case 409:
			return "CONFLICT";
		default:
			return status !== undefined && status >= 500 ? "UPSTREAM" : "UNKNOWN";
	}
}

/**
 * vNext: unified code resolution for the tool-layer error envelope.
 * An explicit code set at throw time wins (REF_AMBIGUOUS / WIRE_HYGIENE /
 * STATE_TRANSITION …); otherwise the HTTP-status mapping applies.
 *
 * 🔴 pi-onedev#181：**取消是病因事实，不是 HTTP 状态**。有些取消生产者（Direct 的 me
 * 订阅中止、连接池里"已排队未发"的取消）手写 `OneDevError` 时只带 `cause.code`，
 * 过去会在这里落进 `errorCodeFromStatus(undefined) = UNKNOWN` —— 和 `protocolError`
 * 那条路径（`envelopeCode` 已改映射自身）形成两个答案。这里把"病因 = CANCELLED"补成
 * 同一个答案：信封唯一可分支的字段必须与病因面同源（决议 #168 §2）。
 */
export function classifyErrorCode(err: unknown): ErrorCode {
	if (err instanceof OneDevError) {
		if (err.code !== undefined) return err.code;
		if (err.cause?.code === "CANCELLED") return "CANCELLED";
		return errorCodeFromStatus(err.status);
	}
	return "UNKNOWN";
}

/** Translate a raw OneDev/HTTP error into a foolproof human message. */
export function translateError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	const status = err instanceof OneDevError ? err.status : undefined;

	// Link spec 1:N cardinality (most common pitfall)
	if (
		raw.includes("Opposite side of link spec is not multiple") ||
		(raw.includes("already linked") && raw.includes("link spec"))
	) {
		return `该工单已有一个父节点(Sub Issues 1:N)，一个子工单只能归属一个父工单。依赖/关联请用 Related(2)；specId>2 为实例自定义 spec，请以 docs/agents/issue-tracker.md 为准；不要用 Sub Issues(1)。原始错误: ${truncate(raw, 180)}`;
	}
	if (raw.includes("cannot link an issue to itself")) {
		return "不能将工单链接到自身：source 与 target 不能相同";
	}
	// Auth
	if (status === 401 || raw.includes("HTTP 401") || raw.includes("unauthorized")) {
		return `认证失败：PAT 无效/过期或账号错误。请检查 ~/.config/pi-onedev/config.json 的 token（权限 0600）或 PI_ONEDEV_TOKEN / PI_ONEDEV_SERVER。原始错误: ${truncate(raw, 180)}`;
	}
	// 404 project / issue
	if (status === 404 || raw.includes("HTTP 404")) {
		if (raw.toLowerCase().includes("project")) {
			return `项目未找到：请检查 project 路径是否正确。OneDev 使用扁平路径（flat projectPath，如 "a/b/c"），不是 Gitea 的 owner/repo 缩写；确保路径完整且大小写一致。原始错误: ${truncate(raw, 200)}`;
		}
		if (raw.toLowerCase().includes("issue")) {
			return `工单未找到：请检查引用格式 "projectPath#number"（如 "my-group/my-project#12"），确认项目路径与编号正确。原始错误: ${truncate(raw, 200)}`;
		}
		return `资源未找到(404)：${truncate(raw, 240)}`;
	}
	// 403
	if (status === 403 || raw.includes("HTTP 403")) {
		return `权限不足(403)：当前 PAT/账号无此操作权限，请检查 OneDev 项目角色与组成员。原始错误: ${truncate(raw, 200)}`;
	}
	// 400 validation / duplicate project
	if (status === 400 || raw.includes("HTTP 400")) {
		if (raw.toLowerCase().includes("already exists") || raw.toLowerCase().includes("duplicate")) {
			return `已存在同名项目/资源：名称冲突，请换一个名称或直接使用现有项目。原始错误: ${truncate(raw, 200)}`;
		}
		if (raw.toLowerCase().includes("validation")) {
			return `参数校验失败(400)：${truncate(raw, 240)}`;
		}
		return `请求错误(400)：${truncate(raw, 240)}`;
	}
	// Invalid issue ref
	if (raw.includes("invalid issue reference")) {
		return `${raw} — 正确格式为 "projectPath#number"、"#number" 或 "number"（后两者需配合 project 参数）`;
	}
	// Unsafe path blocked
	if (raw.includes("blocked unsafe API path") || raw.includes("blocked outbound URL")) {
		return `内部安全拦截：${truncate(raw, 240)}（如误判请报告）`;
	}
	// Plain "project ... not found" (resolveProject without HTTP status)
	if (raw.includes('project "') && raw.includes("not found")) {
		return `项目未找到：请检查 project 路径是否正确。OneDev 使用扁平路径（flat projectPath，如 "a/b/c"），不是 Gitea 的 owner/repo 缩写；确保路径完整且大小写一致。原始错误: ${truncate(raw, 200)}`;
	}
	if (raw.includes("issue") && raw.includes("not found")) {
		return `工单未找到：请检查引用格式 "projectPath#number"（如 "my-group/my-project#12"），确认项目路径与编号正确。原始错误: ${truncate(raw, 200)}`;
	}
	// Generic OneDevError with HTTP status
	if (status !== undefined) {
		return `OneDev 请求失败(HTTP ${status})：${truncate(raw, 280)}`;
	}
	return raw;
}

function truncate(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

// ---------------------------------------------------------------------------
// Issue-reference copy (Issue #4: dual-space resolution + error tiers).
// All human-facing ref wording is constructed HERE so it lives in one place;
// callers throw OneDevError(<text>) directly. Avoid English "not found"/
// "issue" markers so translateError passes these through untouched.
// ---------------------------------------------------------------------------

/** Tier 1 — malformed reference grammar. */
export function invalidIssueRefText(ref: string): string {
	return `工单引用格式非法：「${truncate(ref, 60)}」。正确格式为 "projectPath#number"（如 "my-group/my-project#12"）、"#number" 或 "number"（后两者需配合 project 参数）`;
}

/** Tier 2 — well-formed number, absent from this project AND not a global internal id. */
export function issueNotInProjectText(projectPath: string, number: number): string {
	return `工单未找到：编号 ${number} 在项目 ${projectPath} 中不存在。请用 onedev_issues action=list(project="${projectPath}") 确认真实编号；注意项目内编号(number)与全局内部 id(id)是两个编号空间，create/get 响应中的 id 字段是全局内部 id。原始引用: ${projectPath}#${number}`;
}

/** Tier 3a — number miss, internal-id hit, but the id belongs to ANOTHER project: refuse silent retarget. */
export function suspectedInternalIdText(
	ref: string,
	wantedProject: string,
	realProject: string,
	realNumber: number
): string {
	return `疑似误用全局内部 id：引用 ${truncate(ref, 80)} 在项目 ${wantedProject} 中查无此编号，但该数字作为全局内部 id 对应 ${realProject}#${realNumber}（属于另一个项目）。为防误改/误关，不自动改写目标；确认后请使用 "${realProject}#${realNumber}"，或核对 projectPath 是否写错`;
}

/** Tier 3b — bare "#N"/"N" without any project context: list candidate projects carrying that number. */
export function bareRefAmbiguousText(number: number, candidates: string[]): string {
	if (candidates.length === 0)
		return `引用 "${number}" 或 "#${number}" 未指定 project，无法唯一定位工单；所有可见项目中都没有编号 ${number}（也非有效的全局内部 id）。请先用 onedev_issues action=list 找到目标工单的项目路径与编号`;
	return `引用 "${number}" 或 "#${number}" 未指定 project，无法唯一定位工单。候选：${candidates.join("、")} — 请用完整的 "projectPath#number" 重试`;
}

/**
 * Link-spec copy (Issue #16): stock OneDev ships ONLY two link specs
 * (DefaultDataService.java: id 1 = "Sub Issues"/"Parent Issue" source=parent
 * side 1:N; id 2 = "Related", symmetric). There is NO stock "Blocks(3)" —
 * specId>2 is an instance-customized spec whose real id must be read from
 * docs/agents/issue-tracker.md.
 */
export const STOCK_LINK_SPECS_TEXT =
	'stock 仅内置 spec 1="Sub Issues"（source=父侧，1:N）与 spec 2="Related"（对称）';

/** Hint appended when a link op uses a non-stock specId (>2). */
export function customSpecHintText(specId: number): string {
	return `specId ${specId} 不是 stock spec（${STOCK_LINK_SPECS_TEXT}），属实例自定义 spec：真实 id 与方向语义请以 docs/agents/issue-tracker.md 为准`;
}

/**
 * Wrap an async op, rethrowing with a translated message as OneDevError.
 * R2 #14: the result is marked translated so batch paths never double-translate.
 */
export async function withFoolproof<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		const msg = translateError(err);
		// Preserve original status when available for callers that branch on it.
		// vNext: carry the stable ErrorCode on the wrapped error so batch items
		// and tool envelopes expose {code} without re-parsing the message.
		const status = err instanceof OneDevError ? err.status : undefined;
		// pi-onedev#171：结构化病因必须跟着翻译层走完，否则 doctor/诊断在
		// `withFoolproof` 这一层就把 cause 弄丢了。
		const cause = err instanceof OneDevError ? err.cause : undefined;
		throw new OneDevError(msg, status, true, {
			code: classifyErrorCode(err),
			...(cause ? { cause } : {}),
		});
	}
}

/**
 * R2 #14: error message for batch result elements. An already-translated
 * OneDevError is used verbatim; only raw errors go through translateError.
 * Prevents nested guidance like "工单未找到：... 原始错误: 工单未找到：... 原始错误: ...".
 */
export function batchItemError(err: unknown): string {
	if (err instanceof OneDevError && err.translated) return err.message;
	return translateError(err);
}

// ---------------------------------------------------------------------------
// Tool-layer structured error envelope (wayfinder vNext, item F).
// Every registered tool funnels throws through this shape instead of emitting
// a bare string, so agents can branch on {status, code} and read {hint}.
// ---------------------------------------------------------------------------

export interface ErrorEnvelope {
	status: "error";
	code: ErrorCode;
	message: string;
	hint?: string;
}

/**
 * Shape any thrown value into the structured error envelope.
 *
 * 🔴 已声明的口径 delta（pi-onedev#171 轮 3 / W-2）：两条分支的 message 前缀不同，这是
 * **故意的契约**，不是遗留意外。
 *
 * - `OneDevError` 分支：`message` 就是 `err.message`，**不拼** `pi-onedev error: ` 前缀 ——
 *   OneDevError 的 message 本身就是面向用户的成品文案（多数已自带 `pi-onedev: ` 或中文
 *   行动指引），再拼一次只会得到 `pi-onedev error: pi-onedev: …` 这种重复前缀。
 * - 裸抛出物分支：仍拼 `pi-onedev error: ` —— 那些 message 是原始技术异常文本，
 *   需要一个来源标记。
 *
 * 由此产生的一个真实变化（轮 3 W-3 的后果）：config 阶段错误从裸 `Error` 变 `OneDevError`
 * 之后，工具信封 message 由 `pi-onedev error: pi-onedev: unknown account …` 变成
 * `pi-onedev: unknown account …`。**形状仍是 `{status,code,message,hint?}`、code 不变、
 * 语义不变**，只是少掉那个重复前缀。两条分支各自被
 * `test/guards/config-stage-cause.guard.test.ts` 的「W-2 口径 delta」组用 `toEqual` 钉死。
 */
export function errorEnvelope(err: unknown): ErrorEnvelope {
	if (err instanceof OneDevError) {
		return {
			status: "error",
			code: classifyErrorCode(err),
			message: err.message,
			...(err.hint ? { hint: err.hint } : {}),
		};
	}
	const raw = err instanceof Error ? err.message : String(err);
	return { status: "error", code: "UNKNOWN", message: `pi-onedev error: ${raw}` };
}
