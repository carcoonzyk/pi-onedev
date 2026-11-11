/**
 * Foolproof error translation (Issue #4).
 * Keeps tool prompts cheap: all human-friendly messages live in code, not in
 * system prompts. Every OneDev raw error is mapped to a concise Chinese hint
 * with an actionable fix.
 */

import { OneDevError } from "./client.js";
import type { ErrorCode } from "./client.js";
import { errorCodeFromStatus } from "./runtime/error-code.js";

/** Re-export the machine-readable classification so consumers import it from here (vNext contract). */
export type { ErrorCode } from "./client.js";

/**
 * vNext: map an HTTP status to its stable error code.
 *
 * 🔴 判据本体在 `runtime/error-code.ts`（**唯一**一份）：协议层 `envelopeCode` 也 import 它。
 * 这里只做公共 API 的再导出，让 30+ 个既有 import 点一行都不用改。
 *
 * 枚举成员数：**十个**（pi-onedev#181 起）。第十个 `CANCELLED` 不是从 HTTP 状态映射来的
 * ——它只由"调用方取消"这一病因给出（见 `classifyErrorCode`），因此本函数的取值集合
 * 仍是原来的九个；把取消塞进状态映射只会伪造一个不存在的 HTTP 语义。
 */
export { errorCodeFromStatus };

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

/**
 * 🔴 翻译层 = **原地翻译**：绝不重建错误对象（pi-onedev#181 轮 5）。
 *
 * ---------------------------------------------------------------------------
 * 为什么把"重建"这个机制删掉
 * ---------------------------------------------------------------------------
 * 病史：业务层曾有十几处 `throw new OneDevError(translateError(err), status, true)` —— 只搬
 * 文案与状态，`code` 与 `cause` 一起蒸发（取消于是回落 UNKNOWN）。r2–r4 试图用"唯一重建点"
 * + census 堵住它，判据从字面量 → 中转变量 → AST 污点 → 包装器/跨模块，reviewer 每轮都能用
 * **新写法**绕过（r4 用两个新文件：与 `batchItemError` 同形的 wrapper、`import { translateError
 * as tr }`，census 全绿）。四次同类逃逸的共同前提是「重建」这个机制本身存在 —— 只要还在
 * `new OneDevError(<已翻译文本>, …)`，病因就可能被下一代人写丢，而任何"按名字识别 wrapper /
 * 污点传播"的判据都能被别名与新导出绕过。
 *
 * 于是 r5 删机制：`OneDevError` 的 `status`/`code`/`cause` 是 **readonly**（见
 * `runtime/error.ts`），翻译只改**呈现层**（message / translated / hint）并返回**同一引用**。
 * 「翻译后重抛」与「原地改文案」从此是同一件事 ⇒ 不存在可写的重建点，cause/code 物理上丢不了。
 * 判据也随之回到**行为**：`test/guards/translate-in-place.guard.test.ts` 对每个站点断言
 * "抛出的就是夹具抛出的那个实例" + 信封 code/cause。
 */
export interface TranslatedErrorDecoration {
	/** 纯文案装饰（如追加"specId>2 是自定义 spec"的提示），不参与分类。 */
	message?: (translated: string) => string;
	/** 覆盖 hint（不传则保留源错误的 hint —— 诊断提示不得因翻译而蒸发）。 */
	hint?: string;
}

/**
 * 把翻译好的文案**挂回原对象**并返回同一引用。
 *
 * 🔴 这里**没有** `code` 装饰（pi-onedev#181 轮 4 / review r3 的 P2-1）：信封 code 是**病因的
 * 函数**（`classifyErrorCode`），翻译层无权另立答案；"写已落地"这类事实由 `message`/`hint`
 * 承担。真要另一个 code，就得在**病因**上说得出口（另立 FailureCauseCode），而不是贴标签。
 *
 * 唯一的"新建"分支是输入**根本不是** `OneDevError`（裸 Error / 字符串 / 任意抛出物）：
 * 那种输入没有 cause/code 可丢，属于**转换**而不是重建。
 */
export function translateInPlace(
	err: unknown,
	decorate: TranslatedErrorDecoration = {}
): OneDevError {
	const translated = translateError(err);
	const message = decorate.message ? decorate.message(translated) : translated;
	if (err instanceof OneDevError) {
		// 同一引用：status / code / cause 是 readonly，连"搬"都不需要。
		err.message = message;
		err.translated = true;
		if (decorate.hint !== undefined) err.hint = decorate.hint;
		return err;
	}
	const status = (err as { status?: number } | undefined)?.status;
	return new OneDevError(
		message,
		status,
		true,
		decorate.hint === undefined ? undefined : { hint: decorate.hint }
	);
}

/** `throw` 位置用的薄壳：与 `translateInPlace` 同一份实现，不写第二份判据。 */
export function rethrowTranslated(err: unknown): never {
	throw translateInPlace(err);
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
		// pi-onedev#171：结构化病因必须跟着翻译层走完，否则 doctor/诊断在这一层就把 cause
		// 弄丢了。pi-onedev#181 轮 5：原地翻译（改文案、不换对象）⇒ cause/code 不用"搬"。
		throw translateInPlace(err);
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
