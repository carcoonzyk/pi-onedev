/**
 * Issue #18 — listIssues pagination foolproofing.
 *
 * OneDev server facts (server-core IssueResource.java queryIssues ~L268-289
 * + RestConstants.java):
 *   - `if (!SecurityUtils.isAdministrator(subject) && count >
 *     RestConstants.MAX_PAGE_SIZE) throw new NotAcceptableException(...)`
 *     with MAX_PAGE_SIZE = 100 → a non-admin account gets a hard 4xx for
 *     count > 100.
 * The client therefore clamps limit to 100 and reports it (傻瓜化：告知而非
 * 静默). The offset path is a SINGLE-PAGE window by design (no continuation);
 * that contract is documented in docs/agents/onedev.md.
 * Runs against built dist/ (`npm run build` first).
 */
import { describe, expect, it } from "vitest";

const { clampPageLimit, listIssuesDetailed } = await import(
	new URL("../dist/issues.js", import.meta.url).pathname
);

interface GetCall {
	path: string;
	query: Record<string, unknown>;
}

function makeCli(page: number): {
	cli: never;
	gets: GetCall[];
	pagedLimits: (number | undefined)[];
} {
	const gets: GetCall[] = [];
	const pagedLimits: (number | undefined)[] = [];
	const cli = {
		async get(path: string, query: Record<string, unknown>) {
			gets.push({ path, query });
			// single page of `page` rows regardless of requested count
			return Array.from({ length: page }, (_v, i) => ({ id: i, number: i, title: "t" }));
		},
		async getPaged(_path: string, _query: unknown, limit?: number) {
			pagedLimits.push(limit);
			const max = typeof limit === "number" ? limit : page;
			return Array.from({ length: Math.min(max, page) }, (_v, i) => ({
				id: i,
				number: i,
				title: "t",
			}));
		},
	};
	return { cli: cli as never, gets, pagedLimits };
}

describe("clampPageLimit (#18)", () => {
	it("clamps >100 to the OneDev MAX_PAGE_SIZE and flags it", () => {
		expect(clampPageLimit(250)).toEqual({ limit: 100, clamped: true });
		expect(clampPageLimit(100)).toEqual({ limit: 100, clamped: false });
		expect(clampPageLimit(50)).toEqual({ limit: 50, clamped: false });
		expect(clampPageLimit(undefined)).toEqual({ limit: 100, clamped: false });
	});
});

describe("listIssuesDetailed clamping + pagination (#18 / #39)", () => {
	it("paged path: limit 250 is passed through to getPaged without clamping (#39)", async () => {
		const { cli, pagedLimits } = makeCli(300);
		const r = await listIssuesDetailed(cli, { project: "p", limit: 250 });
		expect(pagedLimits).toEqual([250]);
		expect(r.issues).toHaveLength(250);
		expect(r.hint).toBeUndefined();
	});

	it("offset path: single-page window, count is clamped too", async () => {
		const { cli, gets } = makeCli(5);
		const r = await listIssuesDetailed(cli, { offset: 200, limit: 500 });
		expect(gets).toHaveLength(1);
		expect(gets[0].query.offset).toBe(200);
		expect(gets[0].query.count).toBe(100);
		expect(r.hint).toBeDefined();
		expect(r.hint).toContain("100");
		expect(r.hint).toContain("钳制");
	});

	it("no hint when the request fits within the ceiling", async () => {
		const { cli, pagedLimits } = makeCli(3);
		const r = await listIssuesDetailed(cli, { limit: 50 });
		expect(pagedLimits).toEqual([50]);
		expect(r.hint).toBeUndefined();
	});

	it("offset path: no hint when count fits within the ceiling", async () => {
		const { cli, gets } = makeCli(3);
		const r = await listIssuesDetailed(cli, { offset: 10, limit: 50 });
		expect(gets).toHaveLength(1);
		expect(gets[0].query.count).toBe(50);
		expect(r.hint).toBeUndefined();
	});
});
