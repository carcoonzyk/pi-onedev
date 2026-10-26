/**
 * vNext C+E contracts: config-driven terminal states and the ready frontier
 * query.
 *
 * - readStateConfig: closedStates/reopenState defaults, trimming, fail-fast
 *   validation (these feed close targets and the ready non-terminal chain).
 * - buildReadyQuery: per-terminal-state `"State" is not "<X>"` and-chain,
 *   optional `"Title" contains …"` prefix, raw caller query appended LAST and
 *   verbatim; every injected value passes qv() escaping.
 * - readyIssues on the wire: the composed query rides URLSearchParams (quotes/
 *   slashes/space percent-encoded, never raw) alongside the Project criterion.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readStateConfig } from "../src/config.js";
import { DEFAULT_READY_BLOCKING_LINK_NAMES, buildReadyQuery } from "../src/ready.js";
import type { RawConfig } from "../src/types.js";

const raw = (json: string): RawConfig => JSON.parse(json) as RawConfig;
const BLOCKING = ["Blocked By"];

describe("readStateConfig (vNext C)", () => {
	it('defaults to closedStates=["Closed"], reopenState="Open"', () => {
		expect(readStateConfig(null)).toEqual({ closedStates: ["Closed"], reopenState: "Open" });
		expect(readStateConfig(undefined)).toEqual({ closedStates: ["Closed"], reopenState: "Open" });
	});

	it("accepts multi-terminal instances and trims both fields", () => {
		expect(
			readStateConfig(raw('{"closedStates":[" Closed ","Discarded"],"reopenState":" Todo "}'))
		).toEqual({ closedStates: ["Closed", "Discarded"], reopenState: "Todo" });
	});

	it("fails fast with a closedStates-named error on invalid shapes", () => {
		expect(() => readStateConfig(raw('{"closedStates":[]}'))).toThrow(/closedStates/);
		expect(() => readStateConfig(raw('{"closedStates":[""]}'))).toThrow(/closedStates/);
		expect(() => readStateConfig(raw('{"closedStates":"Closed"}'))).toThrow(/closedStates/);
	});

	it("fails fast with a reopenState-named error on invalid shapes", () => {
		expect(() => readStateConfig(raw('{"reopenState":""}'))).toThrow(/reopenState/);
		expect(() => readStateConfig(raw('{"reopenState":"  "}'))).toThrow(/reopenState/);
	});
});

describe("buildReadyQuery (vNext E / pi-onedev#72)", () => {
	it("默认阻塞名是 Blocked By（#97 给 Blocks 补的 opposite 名）", () => {
		expect([...DEFAULT_READY_BLOCKING_LINK_NAMES]).toEqual(["Blocked By"]);
	});

	it("single terminal state -> one not-criterion, plus the pushed-down leaf/unassigned/blocking predicates", () => {
		expect(buildReadyQuery({ closedStates: ["Closed"], blockingLinkNames: BLOCKING })).toBe(
			'"State" is not "Closed" and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed"))'
		);
	});

	it("multi-terminal chain is order-stable and and-combined (both at top level and inside the blocking predicate)", () => {
		expect(
			buildReadyQuery({ closedStates: ["Closed", "Discarded"], blockingLinkNames: BLOCKING })
		).toBe(
			'"State" is not "Closed" and "State" is not "Discarded" and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed" and "State" is not "Discarded"))'
		);
	});

	it("multiple blocking link names = one negation each (union of blocking specs, AND of NOTs)", () => {
		expect(
			buildReadyQuery({ closedStates: ["Closed"], blockingLinkNames: ["Blocked By", "Depends On"] })
		).toBe(
			'"State" is not "Closed" and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed")) and not (any "Depends On" matching ("State" is not "Closed"))'
		);
	});

	it("escapes titlePrefix through qv (embedded quote AND backslash survive)", () => {
		expect(
			buildReadyQuery({
				closedStates: ["Closed"],
				blockingLinkNames: BLOCKING,
				titlePrefix: 'fix "regression" \\ done',
			})
		).toBe(
			`"State" is not "Closed" and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed")) and "Title" contains "fix \\"regression\\" \\\\ done"`
		);
	});

	it("appends the caller query LAST, verbatim, after the state chain + prefix", () => {
		expect(
			buildReadyQuery({
				closedStates: ["Closed"],
				blockingLinkNames: BLOCKING,
				titlePrefix: "wf",
				query: '"Assignee" is "me"',
			})
		).toBe(
			'"State" is not "Closed" and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed")) and "Title" contains "wf" and "Assignee" is "me"'
		);
	});

	it("empty closedStates: the blocking predicate degenerates to `has any` (no empty group)", () => {
		expect(
			buildReadyQuery({ closedStates: [], blockingLinkNames: BLOCKING, titlePrefix: "", query: "" })
		).toBe(
			'not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (has any "Blocked By")'
		);
	});

	it('map anchor = two separate Project conjuncts (pi-onedev#96 / #87: "Number" is "path#N" is a 406)', () => {
		const q = buildReadyQuery({
			closedStates: ["Closed"],
			blockingLinkNames: BLOCKING,
			map: { projectPath: "demo/proj", number: 84 },
		});
		expect(q).toBe(
			'"State" is not "Closed" and any "Parent Issue" matching ("Project" is "demo/proj" and "Number" is "84") and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty and not (any "Blocked By" matching ("State" is not "Closed"))'
		);
		// 语法陷阱 1/2：括号是语法、算子不加引号。
		expect(q).toContain('not (has any "Sub Issues")');
		expect(q).not.toContain('"has any"');
		expect(q).not.toMatch(/not has any/);
	});

	it("without a map the anchor clause is absent (project-wide scan preserved)", () => {
		expect(
			buildReadyQuery({ closedStates: ["Closed"], blockingLinkNames: BLOCKING })
		).not.toContain('"Parent Issue"');
	});
});

describe("readyIssues wire encoding of titlePrefix/query (vNext E)", () => {
	const fetchMock = vi.hoisted(() => vi.fn());
	vi.stubGlobal("fetch", fetchMock);

	afterEach(() => {
		fetchMock.mockReset();
	});

	it("percent-encodes quotes/spaces/slashes; values stay qv-escaped after decoding", async () => {
		const { OneDevClient } = await import("../src/client.js");
		const { readyIssues } = await import("../src/ready.js");
		fetchMock.mockResolvedValue({
			ok: true,
			status: 200,
			text: async () => "[]", // zero rows -> no per-issue follow-up calls
		});
		const cli = new OneDevClient({
			name: "test",
			server: "https://onedev.example.test",
			token: "0123456789abcdef",
		});
		const r = await readyIssues(cli, {
			project: "demo/proj",
			// pi-onedev#72：阻塞轴恒开且下推；本用例只测 query 编码。
			closedStates: ["Closed", "Discarded"],
			titlePrefix: "wf fix",
			query: '"Assignee" is "me"',
		});
		expect(r.checked).toBe(0);

		const [url] = fetchMock.mock.calls[0];
		// no raw quotes ever ride the request target
		expect(url).not.toContain('"');
		// decoding restores the exact composed query: chain + prefix + passthrough last
		const sent = new URL(String(url)).searchParams.get("query") ?? "";
		expect(sent).toBe(
			'"Project" is "demo/proj" and "State" is not "Closed" and "State" is not "Discarded" ' +
				'and not (has any "Sub Issues") and not ("Type" is "map") and not ("Tags" is "wayfinder:map") and "Assignees" is empty ' +
				'and not (any "Blocked By" matching ("State" is not "Closed" and "State" is not "Discarded")) ' +
				'and "Title" contains "wf fix" and "Assignee" is "me"'
		);
		// #96: 单页窗口（offset 路径）——恒 1 次请求，不走 getPaged 续页。
		expect(fetchMock.mock.calls.length).toBe(1);
		expect(String(url)).toContain("offset=0");
	});
});
