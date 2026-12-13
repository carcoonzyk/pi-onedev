/**
 * 阻塞轴的**名字契约**与**下推失败翻译**（pi-onedev#221 从 `src/ready.ts` 抽出）。
 *
 * 抽出理由不是"文件长了就切"：这两件事都是「阻塞 link spec 的名字」这一个事实的
 * 两个面 —— ① 入参归一（哪些名字合法），② 服务端拒绝时的结构化病因（缺哪个名字）。
 * 它们与「前沿怎么下潜」正交，留在 `ready.ts` 里只会让那个文件同时承载三件事。
 *
 * 纪律（`pi-onedev#72` ruling 3）：过滤恒开，**绝不**退回未过滤集合。因此：
 *   - 缺省 / `null` ⇒ 默认 `["Blocked By"]`（"没传参数"只表示"正常前沿"）；
 *   - `[]` / 非数组 / 空串元素 ⇒ 零 HTTP `VALIDATION`（旧 `#82` 的"关闭过滤"口子已不存在）；
 *   - 服务端拒绝（406 或 `HTTP 500 Link spec not found: <name>`）⇒ 结构化错误点名叫缺哪个
 *     名字并指路 `~administration/settings/issue-links`，其余失败（401/网络）原样透传。
 */

import { OneDevError } from "../client.js";
import { DEFAULT_READY_BLOCKING_LINK_NAMES } from "./ready-query.js";

/** One fail-closed shape for every `blockingLinkNames` violation (pi-onedev#72). */
function blockingLinkError(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/**
 * Resolve + validate `blockingLinkNames` (pi-onedev#72).
 *
 * Omitted / `null` ⇒ the default (`["Blocked By"]`), because the filter being
 * always-on is the whole point: "no parameter" must mean "the normal frontier",
 * never "no filter".
 *
 * Everything else that cannot name a real link spec throws BEFORE any HTTP:
 *   - not an array (`"Blocked By"`, a number …);
 *   - an empty array — this is the OLD `#82` escape hatch ("explicitly disable
 *     the filter") wearing a new type; there is no unfiltered frontier any more,
 *     so it is a validation error rather than a silent degradation;
 *   - an element that is not a non-empty string (numbers were the old spec-id
 *     form; blank names can never match a spec).
 */
export function resolveBlockingLinkNames(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [...DEFAULT_READY_BLOCKING_LINK_NAMES];
	if (!Array.isArray(raw))
		throw blockingLinkError(
			`ready: blockingLinkNames 必须是 link spec 名字数组（实际 ${typeof raw}）——拒绝静默当成「不过滤」`,
			'blockingLinkNames: ["Blocked By"]（默认，按入边过滤）；本实例若用别的名字，传该名字数组；不允许用 [] 关闭过滤（pi-onedev#72：过滤恒开）'
		);
	if (raw.length === 0)
		throw blockingLinkError(
			'ready: blockingLinkNames 为空数组 —— 那就是「关闭阻塞过滤」，而 pi-onedev#72 起该状态已不存在（下推后过滤恒开，未过滤集合不能再叫 frontier）。请给名字（默认 ["Blocked By"]）',
			'blockingLinkNames: ["Blocked By"] = 按「入边邻居仍开放」过滤；若本实例的阻塞 spec 叫别的名字，传真实名字'
		);
	const names: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string" || value.trim().length === 0)
			throw blockingLinkError(
				`ready: blockingLinkNames 含非法 link spec 名 ${JSON.stringify(value)} —— 只接受非空字符串（数字是已删除的 spec-id 形态；OneDev DSL 只吃名字，空名永远匹配不到 spec）`,
				'blockingLinkNames: ["Blocked By"]；名字以 ~administration/settings/issue-links 里的 link spec 名为准'
			);
		const name = value.trim();
		if (!names.includes(name)) names.push(name);
	}
	return names;
}

/** Live-verified unknown-link-name text (OneDev 500 `Link spec not found: <name>`). */
const LINK_SPEC_MISSING_RE = /link spec not found|unknown link spec/i;

/**
 * Turn a rejected frontier query into a STRUCTURED, actionable error
 * (pi-onedev#72 ruling 3: never degrade to an unfiltered set).
 *
 * Two upstream shapes are covered because the instance can answer either:
 *   - 406 — a malformed criterion (this is what `#72` comment 5978 recorded for
 *     an unknown link name);
 *   - `HTTP 500 … Link spec not found: <name>` — what this instance actually
 *     returns today for a name that is not configured (live-verified).
 *
 * Anything else is rethrown unchanged: a 401 or a network failure must not be
 * dressed up as "your link spec is missing".
 */
export function wrapBlockingPushdownFailure(err: unknown, linkNames: readonly string[]): Error {
	const status = err instanceof OneDevError ? err.status : undefined;
	const raw = err instanceof Error ? err.message : String(err);
	// 非本诉求的失败原样返回（身份不变 ⇒ OneDevError 的 status/code 仍可被信封使用）。
	if (status !== 406 && !LINK_SPEC_MISSING_RE.test(raw))
		return err instanceof Error ? err : new Error(String(err));
	const names = linkNames.map((n) => `「${n}」`).join("、");
	return new OneDevError(
		`ready: 阻塞谓词下推被服务端拒绝 —— 本实例很可能没有配置 link spec ${names}（OneDev DSL 只认 link 名字，查不到该名字就报错）。原始错误: ${raw}`,
		status,
		true,
		{
			code: "VALIDATION",
			hint: `到 ~administration/settings/issue-links 配置名为 ${names} 的 link spec（pi-onedev#97：Blocks 的 opposite 名必须是 Blocked By，且勾 Asymmetric），或用 blockingLinkNames 指向本实例真实存在的阻塞 link 名；本工具不会退回未过滤集合`,
		}
	);
}
