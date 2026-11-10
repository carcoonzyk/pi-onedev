/**
 * Issue **读·列表** 面：查询构造 + 分页抓取（pi-onedev#45 从 877 行的 `src/issues.ts` 拆出）。
 *
 * Live-verified OneDev 16.5.6 REST 语义（本仓对 /issues 面的权威口径，其余子模块均引用此处）：
 * - GET  /issues?offset&count&query=<OneDev query language>
 *   (field names AND values need double quotes: `"State" is "Open"`)
 * - The endpoint takes NO project parameter; scope via the query language:
 *   `"Project" is "<full project path>"`. The value must be the FULL PATH
 *   (source: ProjectCriteria.java -> WildcardUtils.matchPath, wildcards ok);
 *   a bare project NAME matches nothing. Slashes MUST be %2F-encoded in the
 *   URL — a bare "/" makes the criterion silently match nothing. Our HTTP
 *   layer serializes params with URLSearchParams, which always emits %2F.
 * - Issue numbers are per-project; REST paths use the internal id, so number
 *   references are resolved via `"Project" is "<path>" and "Number" is "<n>"`
 *   (see ./ref.ts).
 */

import { type OneDevClient, OneDevError } from "../client.js";
import { translateError } from "../errors.js";
import { qv } from "../format.js";
import type { ListCompleteness } from "../list-envelope.js";
import { listCompleteness } from "../list-envelope.js";
import { PAGE_SIZE } from "../runtime/paging.js";
import type { Issue } from "../types.js";

export interface ListIssuesOpts {
	/** Project path scope, e.g. "pi-onedev-smoke". */
	project?: string;
	/** "Open" | "Closed", any project state name. */
	state?: string;
	/** Extra raw OneDev query criteria (and-combined). */
	query?: string;
	limit?: number;
	offset?: number;
}

function buildQuery(parts: string[]): string {
	return parts.filter((p) => p && p.length > 0).join(" and ");
}

/**
 * Build the server-side /issues `query` param.
 *
 * opts.project scopes via `"Project" is "<full path>"` (see module docs:
 * full-path values only — names silently match nothing). opts.state and
 * opts.query are and-combined.
 */
export function issueScopeQuery(opts: ListIssuesOpts): string | undefined {
	const parts: string[] = [];
	if (opts.project) parts.push(`"Project" is ${qv(opts.project)}`);
	if (opts.state) parts.push(`"State" is ${qv(opts.state)}`);
	if (opts.query) parts.push(opts.query);
	const q = buildQuery(parts);
	return q.length > 0 ? q : undefined;
}

/**
 * Server-side page-size ceiling: IssueResource.queryIssues rejects
 * count > RestConstants.MAX_PAGE_SIZE (=100) with 422/400 for non-admin
 * accounts (onedev server-core IssueResource.java ~L268-289,
 * RestConstants.java). The client clamps instead of letting the call die.
 *
 * 🔴 本名字**不是**第二个事实源（pi-onedev#172 轮 2 / P2-4）：唯一事实源是
 * `runtime/paging.ts` 的 `PAGE_SIZE`（Direct 与 UDS 分页循环都用它），这里只是别名，
 * 导入面因此一个字都不用改。守卫：`test/guards/page-size-single-source.guard.test.ts`
 * 断言全仓 `ONEDEV_MAX_PAGE_SIZE` 的定义只有一个且初始化式就是 `PAGE_SIZE`。
 */
export const ONEDEV_MAX_PAGE_SIZE = PAGE_SIZE;

/** Clamp a requested page limit to the OneDev server ceiling (告知而非静默：clamped=true 时调用方必须回 hint）。 */
export function clampPageLimit(limit?: number): { limit: number; clamped: boolean } {
	const raw = limit ?? ONEDEV_MAX_PAGE_SIZE;
	const clamped = raw > ONEDEV_MAX_PAGE_SIZE;
	return { limit: Math.min(Math.max(1, Math.floor(raw)), ONEDEV_MAX_PAGE_SIZE), clamped };
}

/**
 * Result of {@link listIssuesDetailed}: issues plus foolproof metadata.
 *
 * `#112`：完整性契约统一为 {@link ListCompleteness} 三件套（`returned` / `truncated` /
 * `nextOffset`）——此前的 `total` 字段名里装的是**返回条数**，冒充“一共有几条”（“还有没有”
 * 只能靠调用方猜）。现在：
 * - 分批路径（offset 省略）：已观察到短页/空页 ⇒ `truncated:false` + `nextOffset:null`；
 *   因命中 `limit` 上限而停且没见过短页 ⇒ `truncated:true` + `nextOffset` 指向续读点。
 * - `offset` 单页窗口：只发一次请求 ⇒ 保守判据（满窗口 ⇒ `truncated:true`），
 *   因为“刚好取完”猜错就是静默少给。
 */
export interface ListIssuesResult extends ListCompleteness {
	issues: Issue[];
	/** Present when the caller-requested single-page count exceeded the server ceiling and was clamped to 100. */
	hint?: string;
}

/**
 * listIssues with foolproof metadata ({@link listIssues} keeps the bare-array shape).
 *
 * - On the paged path (offset omitted), `limit` is the total issues to fetch;
 *   client.ts getPaged loops batches of <= ONEDEV_MAX_PAGE_SIZE across pages.
 * - On the `offset` path (single-page window), single-request `count` is clamped
 *   to ONEDEV_MAX_PAGE_SIZE=100 (non-admin accounts get a hard 4xx from
 *   IssueResource otherwise); the response carries an explicit `hint` whenever
 *   clamping happened.
 */
export async function listIssuesDetailed(
	cli: OneDevClient,
	opts: ListIssuesOpts = {}
): Promise<ListIssuesResult> {
	try {
		const query = issueScopeQuery(opts);
		if (opts.offset !== undefined) {
			// offset path = single-page window (no continuation; see doc above).
			const { limit: count, clamped } = clampPageLimit(opts.limit);
			const hint = clamped
				? `单页窗口 count 已钳制到服务端上限 ${ONEDEV_MAX_PAGE_SIZE}（OneDev RestConstants.MAX_PAGE_SIZE；非 admin 账号 count>100 会被服务端直接拒绝）`
				: undefined;
			const issues = await cli.get<Issue[]>("/issues", {
				offset: opts.offset,
				count,
				query,
			});
			return {
				issues,
				// 单次窗口 ⇒ 只有“本次请求了多大窗口”这一个事实，只能保守判定（见 ListIssuesResult 头注）。
				...listCompleteness({ start: opts.offset, returned: issues.length, window: count }),
				...(hint ? { hint } : {}),
			};
		}
		const paged = await cli.getPagedResult<Issue>("/issues", { query }, opts.limit);
		return { issues: paged.items, ...paged.completeness };
	} catch (err) {
		// 🔴 pi-onedev#175：翻译层不得丢掉结构化病因。取消（CANCELLED）在这里被重新包装成
		// 人类可读文案后，若 cause 一起消失，工具层就只能看到一个无分类的 OneDevError
		//（Codemode 的 decompose/getTree 也走这条读路径）。文案照旧，只把病因带过去。
		const cause = err instanceof OneDevError ? err.cause : undefined;
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true, {
			...(cause === undefined ? {} : { cause }),
		});
	}
}

export async function listIssues(cli: OneDevClient, opts: ListIssuesOpts = {}): Promise<Issue[]> {
	return (await listIssuesDetailed(cli, opts)).issues;
}
