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
import { buildReadyQuery } from "../src/ready.js";
import type { RawConfig } from "../src/types.js";

const raw = (json: string): RawConfig => JSON.parse(json) as RawConfig;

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

describe("buildReadyQuery (vNext E)", () => {
	it("single terminal state -> one not-criterion", () => {
		expect(buildReadyQuery({ closedStates: ["Closed"] })).toBe('"State" is not "Closed"');
	});

	it("multi-terminal chain is order-stable and and-combined", () => {
		expect(buildReadyQuery({ closedStates: ["Closed", "Discarded"] })).toBe(
			'"State" is not "Closed" and "State" is not "Discarded"'
		);
	});

	it("escapes titlePrefix through qv (embedded quote AND backslash survive)", () => {
		expect(
			buildReadyQuery({ closedStates: ["Closed"], titlePrefix: 'fix "regression" \\ done' })
		).toBe(`"State" is not "Closed" and "Title" contains "fix \\"regression\\" \\\\ done"`);
	});

	it("appends the caller query LAST, verbatim, after the state chain + prefix", () => {
		expect(
			buildReadyQuery({
				closedStates: ["Closed"],
				titlePrefix: "wf",
				query: '"Assignee" is "me"',
			})
		).toBe('"State" is not "Closed" and "Title" contains "wf" and "Assignee" is "me"');
	});

	it("empty inputs compose to the empty query (caller decides whether to send)", () => {
		expect(buildReadyQuery({ closedStates: [], titlePrefix: "", query: "" })).toBe("");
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
				'and "Title" contains "wf fix" and "Assignee" is "me"'
		);
	});
});
