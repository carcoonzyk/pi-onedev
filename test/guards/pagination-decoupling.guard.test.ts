/**
 * Regression Guard Test (#39): Decouple batch count and total limit.
 *
 * Prevents regression to #18's defect where clampPageLimit erroneously
 * truncated caller's total `limit` to 100 on the paged path, completely
 * neutering client.ts getPaged's automatic continuation loop.
 *
 * Invariants guarded:
 * 1. Single-batch HTTP request ceiling is always <= 100 (OneDev MAX_PAGE_SIZE).
 * 2. Calling getPaged with limit > 100 transparently continues across pages.
 * 3. Calling getPaged with limit omitted (undefined) pulls across pages until end.
 * 4. Boundary 1: Exactly 100 items terminates cleanly after 2nd empty batch (#41).
 * 5. Boundary 2: 101 items seamlessly concatenates without infinite loop (#41).
 * 6. Anomaly boundaries: Slice protection on oversize response & empty/non-array handling (#41).
 * 7. listIssuesDetailed does NOT clamp total limit on the paged path.
 * 8. listIssuesDetailed DOES clamp single-page count when offset is present.
 * 9. onedev_issues tool registration schema exposes offset and routes to single-page windowing (#40).
 */
import { describe, expect, it } from "vitest";

const { default: register } = await import(
	new URL("../../dist/index.js", import.meta.url).pathname
);
const { DirectOneDevClient, PAGE_SIZE } = await import(
	new URL("../../dist/client.js", import.meta.url).pathname
);
const { ONEDEV_MAX_PAGE_SIZE, listIssuesDetailed } = await import(
	new URL("../../dist/issues.js", import.meta.url).pathname
);

interface RequestRecord {
	path: string;
	query?: Record<string, unknown>;
}

describe("Regression Guard: Pagination Decoupling (#39)", () => {
	it("constant invariants: PAGE_SIZE and ONEDEV_MAX_PAGE_SIZE are both 100", () => {
		expect(PAGE_SIZE).toBe(100);
		expect(ONEDEV_MAX_PAGE_SIZE).toBe(100);
	});

	it("getPaged transparently fetches across pages when limit > 100", async () => {
		const totalAvailable = 300;
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			const count = Number(query?.count ?? 0);
			const offset = Number(query?.offset ?? 0);

			// Server-side strict enforcement: non-admin count > 100 must fail
			if (count > ONEDEV_MAX_PAGE_SIZE) {
				throw new Error(`HTTP 422: count ${count} exceeds MAX_PAGE_SIZE 100`);
			}

			const start = offset;
			const end = Math.min(start + count, totalAvailable);
			if (start >= totalAvailable) return [];
			return Array.from({ length: Math.max(0, end - start) }, (_v, i) => ({
				id: start + i,
				number: start + i,
			}));
		}) as typeof cli.get;

		// Fetch 250 items
		const items = (await cli.getPaged("/issues", {}, 250)) as { id: number; number: number }[];

		expect(items).toHaveLength(250);
		expect(items[0].id).toBe(0);
		expect(items[249].id).toBe(249);

		// Verified 3 batch requests with safe counts
		expect(calls).toHaveLength(3);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });
		expect(calls[1].query).toMatchObject({ offset: 100, count: 100 });
		expect(calls[2].query).toMatchObject({ offset: 200, count: 50 });
		for (const call of calls) {
			expect(Number(call.query?.count)).toBeLessThanOrEqual(100);
		}
	});

	it("getPaged transparently pulls all pages when limit is omitted", async () => {
		const totalAvailable = 235;
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			const count = Number(query?.count ?? 0);
			const offset = Number(query?.offset ?? 0);
			if (count > 100) throw new Error("count > 100");

			const start = offset;
			const end = Math.min(start + count, totalAvailable);
			if (start >= totalAvailable) return [];
			return Array.from({ length: Math.max(0, end - start) }, (_v, i) => ({ id: start + i }));
		}) as typeof cli.get;

		// Default/omitted limit -> fetches all available
		const items = (await cli.getPaged("/issues", {})) as { id: number }[];

		expect(items).toHaveLength(235);
		expect(calls).toHaveLength(3);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });
		expect(calls[1].query).toMatchObject({ offset: 100, count: 100 });
		expect(calls[2].query).toMatchObject({ offset: 200, count: 100 }); // returned 35 < 100 -> broke loop
	});

	it("boundary 1 (#41): exactly 100 items terminates gracefully after 2nd empty batch", async () => {
		const totalAvailable = 100;
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			const count = Number(query?.count ?? 0);
			const offset = Number(query?.offset ?? 0);
			if (count > ONEDEV_MAX_PAGE_SIZE) {
				throw new Error(`HTTP 422: count ${count} exceeds MAX_PAGE_SIZE 100`);
			}
			const start = offset;
			const end = Math.min(start + count, totalAvailable);
			if (start >= totalAvailable) return [];
			return Array.from({ length: Math.max(0, end - start) }, (_v, i) => ({
				id: start + i,
				number: start + i,
			}));
		}) as typeof cli.get;

		// Limit 200 requested against exactly 100 items
		const items = (await cli.getPaged("/issues", {}, 200)) as { id: number; number: number }[];

		expect(items).toHaveLength(100);
		expect(items[0].id).toBe(0);
		expect(items[99].id).toBe(99);
		// 1st request got 100 (full page), 2nd request at offset=100 got [] (graceful break)
		expect(calls).toHaveLength(2);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });
		expect(calls[1].query).toMatchObject({ offset: 100, count: 100 });
	});

	it("boundary 2 (#41): 101 items seamlessly concatenates 2 batches without infinite loop", async () => {
		const totalAvailable = 101;
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			const count = Number(query?.count ?? 0);
			const offset = Number(query?.offset ?? 0);
			if (count > ONEDEV_MAX_PAGE_SIZE) {
				throw new Error(`HTTP 422: count ${count} exceeds MAX_PAGE_SIZE 100`);
			}
			const start = offset;
			const end = Math.min(start + count, totalAvailable);
			if (start >= totalAvailable) return [];
			return Array.from({ length: Math.max(0, end - start) }, (_v, i) => ({
				id: start + i,
				number: start + i,
			}));
		}) as typeof cli.get;

		const items = (await cli.getPaged("/issues", {}, 200)) as { id: number; number: number }[];

		expect(items).toHaveLength(101);
		expect(items[0].id).toBe(0);
		expect(items[99].id).toBe(99);
		expect(items[100].id).toBe(100);
		// 1st batch: 100 items, 2nd batch: 1 item (< 100 -> clean break, no loop)
		expect(calls).toHaveLength(2);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });
		expect(calls[1].query).toMatchObject({ offset: 100, count: 100 });
	});

	it("anomaly boundary (#41): truncates via slice when server returns more items than requested limit", async () => {
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			const count = Number(query?.count ?? 0);
			const offset = Number(query?.offset ?? 0);
			// Buggy upstream returning count + 10 items
			const returnedCount = count + 10;
			return Array.from({ length: returnedCount }, (_v, i) => ({
				id: offset + i,
			}));
		}) as typeof cli.get;

		// Caller requested limit: 105 across pages (1st batch count=100 -> returns 110, exceeds 105)
		const items = (await cli.getPaged("/issues", {}, 105)) as { id: number }[];

		expect(items).toHaveLength(105);
		expect(items[0].id).toBe(0);
		expect(items[104].id).toBe(104);
	});

	it("anomaly boundary (#41): returns empty array immediately when server returns empty or non-array", async () => {
		const calls: RequestRecord[] = [];

		const cli = Object.create(DirectOneDevClient.prototype) as InstanceType<
			typeof DirectOneDevClient
		>;
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			return [];
		}) as typeof cli.get;

		const items = await cli.getPaged("/issues", {}, 100);
		expect(items).toEqual([]);
		expect(calls).toHaveLength(1);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });

		// Non-array response (null) failsafe
		cli.get = (async () => null) as typeof cli.get;
		const nonArrayItems = await cli.getPaged("/issues", {}, 100);
		expect(nonArrayItems).toEqual([]);
	});

	it("guard: listIssuesDetailed never truncates limit to 100 on paged path", async () => {
		let receivedLimit: number | undefined;
		const fakeCli = {
			async getPaged(_path: string, _query: unknown, limit?: number) {
				receivedLimit = limit;
				return Array.from({ length: limit ?? 0 }, (_v, i) => ({ id: i }));
			},
			// #112：listIssuesDetailed 的分批路径改走 getPagedResult（完整性三件套的唯一来源）。
			async getPagedResult(path: string, query: unknown, limit?: number) {
				const items = await this.getPaged(path, query, limit);
				const exhausted = items.length < (limit ?? 0);
				return {
					items,
					exhausted,
					completeness: { returned: items.length, truncated: !exhausted, nextOffset: null },
				};
			},
		};

		const res = await listIssuesDetailed(fakeCli as never, { project: "demo", limit: 500 });
		// Must receive 500, NOT truncated to 100 (#18 regression check)
		expect(receivedLimit).toBe(500);
		expect(res.issues).toHaveLength(500);
		expect(res.hint).toBeUndefined();
	});

	it("guard: listIssuesDetailed clamps single-page count and emits hint on offset path", async () => {
		let singlePageCount: number | undefined;
		const fakeCli = {
			async get(_path: string, query: Record<string, unknown>) {
				singlePageCount = Number(query.count);
				return [{ id: 1 }];
			},
		};

		const res = await listIssuesDetailed(fakeCli as never, { offset: 100, limit: 500 });
		expect(singlePageCount).toBe(100);
		expect(res.hint).toBeDefined();
		expect(res.hint).toContain("100");
		expect(res.hint).toContain("单页窗口");
	});

	it("guard: onedev_issues tool registration exposes offset parameter (#40)", () => {
		interface ToolDef {
			name: string;
			parameters?: { properties?: Record<string, { description?: string }> };
		}
		const defs: ToolDef[] = [];
		register({
			on() {},
			registerTool(def: ToolDef) {
				defs.push(def);
			},
			registerCommand() {},
			async notify() {},
		} as never);
		const issuesDef = defs.find((d) => d.name === "onedev_issue");
		expect(issuesDef).toBeDefined();
		const offsetProp = issuesDef?.parameters?.properties?.offset;
		expect(offsetProp).toBeDefined();
		expect(offsetProp?.description).toContain("0-based offset for single-page windowing");
	});
});
