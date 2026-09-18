/**
 * Directional blocking semantics for onedev_ready (issue pi-onedev#2):
 * only INCOMING edges block — being the SOURCE of a Blocks edge (this issue
 * blocks someone else) must never make it not-ready. Closed neighbors never
 * block, regardless of side. Runs against built dist/.
 */
import { describe, expect, it } from "vitest";
import type { ReadyIssue } from "../src/ready.js";

type Client = InstanceType<typeof import("../dist/client.js")["OneDevClient"]>;

const { readyIssues, isWayfinderMapTitle, hasSubIssueChildren, SPEC_SUB_ISSUES } = await import(
	new URL("../dist/ready.js", import.meta.url).pathname
);

interface Wire {
	id: number;
	number: number;
	title: string;
	state: string;
}

interface FakeData {
	open: Wire[];
	fields?: Record<number, unknown>;
	links?: Record<number, unknown[]>;
	issues?: Record<number, { id: number; state: string }>;
	requests: string[];
}

function makeCli(data: FakeData): Client {
	return {
		async getPaged(): Promise<Wire[]> {
			return data.open;
		},
		async get(path: string): Promise<unknown> {
			data.requests.push(path);
			let m = /^\/issues\/(\d+)\/fields$/.exec(path);
			if (m) return data.fields?.[Number(m[1])] ?? { Assignees: [] };
			m = /^\/issues\/(\d+)\/links$/.exec(path);
			if (m) return data.links?.[Number(m[1])] ?? [];
			m = /^\/issues\/(\d+)$/.exec(path);
			if (m) {
				const hit = data.issues?.[Number(m[1])];
				if (!hit) throw new Error("neighbor not found");
				return hit;
			}
			throw new Error(`unexpected GET ${path}`);
		},
	} as unknown as Client;
}

const CANDIDATE: Wire = { id: 10, number: 1, title: "candidate", state: "Open" };
const SPEC = [5];

describe("findOpenBlockers directional semantics via readyIssues", () => {
	it("SOURCE-side open neighbor does NOT block (issue#2 regression)", async () => {
		const data: FakeData = {
			open: [CANDIDATE],
			fields: {},
			links: { 10: [{ id: 1, sourceId: 10, targetId: 20, specId: 5 }] },
			issues: { 20: { id: 20, state: "Open" } },
			requests: [],
		};
		const r = await readyIssues(makeCli(data), {
			project: "demo",
			blockingSpecIds: SPEC,
			verbose: true,
		});
		expect(r.readyCount).toBe(1);
		expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([1]);
		// direction check: the open neighbor must not even be fetched as a blocker
		expect(data.requests.some((p) => p === "/issues/20")).toBe(false);
	});

	it("TARGET-side open neighbor DOES block", async () => {
		const data: FakeData = {
			open: [CANDIDATE],
			fields: {},
			links: { 10: [{ id: 1, sourceId: 20, targetId: 10, specId: 5 }] },
			issues: { 20: { id: 20, state: "Open" } },
			requests: [],
		};
		const r = await readyIssues(makeCli(data), {
			project: "demo",
			blockingSpecIds: SPEC,
			verbose: true,
		});
		expect(r.readyCount).toBe(0);
		expect(r.issues).toEqual([]);
		expect(r.checked).toBe(1);
		expect(data.requests.some((p) => p === "/issues/20")).toBe(true);
	});

	it("CLOSED neighbor does not block on EITHER side", async () => {
		const data: FakeData = {
			open: [CANDIDATE],
			fields: {},
			links: {
				10: [
					{ id: 1, sourceId: 30, targetId: 10, specId: 5 }, // incoming from closed
					{ id: 2, sourceId: 10, targetId: 31, specId: 5 }, // outgoing to closed
				],
			},
			issues: {
				30: { id: 30, state: "Closed" },
				31: { id: 31, state: "Closed" },
			},
			requests: [],
		};
		const r = await readyIssues(makeCli(data), {
			project: "demo",
			blockingSpecIds: SPEC,
			verbose: true,
		});
		expect(r.readyCount).toBe(1);
		expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([1]);
	});
});

describe("wayfinder map exclusion and leaf-only frontier (pi-onedev#32)", () => {
	it("isWayfinderMapTitle detects map titles and avoids false positives", () => {
		expect(isWayfinderMapTitle("[wayfinder:map] LivingMemory Roadmap")).toBe(true);
		expect(isWayfinderMapTitle("wayfinder:map")).toBe(true);
		expect(isWayfinderMapTitle("wayfinder: map")).toBe(true);
		expect(isWayfinderMapTitle("WAYFINDER:MAP destination")).toBe(true);
		expect(isWayfinderMapTitle("Map feature coordinates")).toBe(false);
		expect(isWayfinderMapTitle("wayfinder:task: implement auth")).toBe(false);
		expect(isWayfinderMapTitle("normal ticket")).toBe(false);
	});

	it("hasSubIssueChildren detects parent issues with spec 1 Sub Issues", () => {
		expect(SPEC_SUB_ISSUES).toBe(1);
		const parentLinks = [{ id: 1, sourceId: 1, targetId: 10, specId: 1 }];
		// Parent side (sourceId === 1) has sub-issues
		expect(hasSubIssueChildren(parentLinks, 1)).toBe(true);
		// Child side (targetId === 10) does NOT have sub-issues
		expect(hasSubIssueChildren(parentLinks, 10)).toBe(false);
		// Non-spec-1 links do not count as sub-issues
		const blockingLinks = [{ id: 2, sourceId: 1, targetId: 10, specId: 3 }];
		expect(hasSubIssueChildren(blockingLinks, 1)).toBe(false);
		// Self-links are ignored
		const selfLink = [{ id: 3, sourceId: 1, targetId: 1, specId: 1 }];
		expect(hasSubIssueChildren(selfLink, 1)).toBe(false);
	});

	it("excludes wayfinder map by title even when it has no links yet", async () => {
		const MAP: Wire = { id: 1, number: 1, title: "[wayfinder:map] Roadmap", state: "Open" };
		const TICKET1: Wire = { id: 2, number: 2, title: "Ticket 1", state: "Open" };
		const TICKET2: Wire = { id: 3, number: 3, title: "Ticket 2", state: "Open" };
		const data: FakeData = {
			open: [MAP, TICKET1, TICKET2],
			fields: {},
			links: {},
			requests: [],
		};
		const r = await readyIssues(makeCli(data), {
			project: "demo",
			verbose: true,
		});
		expect(r.readyCount).toBe(2);
		expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([2, 3]);
		// Early skip: fields/links must not even be requested for the map
		expect(data.requests.some((p) => p === "/issues/1/fields")).toBe(false);
		expect(data.requests.some((p) => p === "/issues/1/links")).toBe(false);
	});

	it("excludes map/parent issue with spec 1 Sub Issues child edges (even without map in title)", async () => {
		const PARENT: Wire = { id: 1, number: 1, title: "Root Milestone Planning", state: "Open" };
		const CHILD1: Wire = { id: 10, number: 10, title: "Implement feature A", state: "Open" };
		const CHILD2: Wire = { id: 11, number: 11, title: "Implement feature B", state: "Open" };
		const data: FakeData = {
			open: [PARENT, CHILD1, CHILD2],
			fields: {},
			links: {
				1: [
					{ id: 101, sourceId: 1, targetId: 10, specId: 1 },
					{ id: 102, sourceId: 1, targetId: 11, specId: 1 },
				],
				10: [{ id: 101, sourceId: 1, targetId: 10, specId: 1 }],
				11: [{ id: 102, sourceId: 1, targetId: 11, specId: 1 }],
			},
			requests: [],
		};
		const r = await readyIssues(makeCli(data), {
			project: "demo",
			verbose: true,
		});
		expect(r.readyCount).toBe(2);
		expect(r.issues.map((i: ReadyIssue) => i.number)).toEqual([10, 11]);
	});

	it("full Wayfinder scenario: map excluded, blocked child excluded, assigned excluded, only unblocked leaf ready", async () => {
		const MAP: Wire = {
			id: 1,
			number: 1,
			title: "[wayfinder:map] LivingMemory Map",
			state: "Open",
		};
		const TICKET_A: Wire = { id: 10, number: 10, title: "Research DB Schema", state: "Open" };
		const TICKET_B: Wire = { id: 11, number: 11, title: "Build Migration", state: "Open" };
		const TICKET_C: Wire = { id: 12, number: 12, title: "Setup Test Pipeline", state: "Open" };
		const EMPTY_MAP: Wire = {
			id: 20,
			number: 20,
			title: "[wayfinder:map] Uncharted Area",
			state: "Open",
		};

		const data: FakeData = {
			open: [MAP, TICKET_A, TICKET_B, TICKET_C, EMPTY_MAP],
			fields: {
				12: { Assignees: ["carcoonzyk"] }, // assigned -> not ready
			},
			links: {
				1: [
					{ id: 1, sourceId: 1, targetId: 10, specId: 1 },
					{ id: 2, sourceId: 1, targetId: 11, specId: 1 },
					{ id: 3, sourceId: 1, targetId: 12, specId: 1 },
				],
				10: [
					{ id: 1, sourceId: 1, targetId: 10, specId: 1 },
					// Ticket A blocks Ticket B (spec 3 Blocks)
					{ id: 50, sourceId: 10, targetId: 11, specId: 3 },
				],
				11: [
					{ id: 2, sourceId: 1, targetId: 11, specId: 1 },
					// Ticket B is blocked by Ticket A (incoming edge: sourceId=10, targetId=11)
					{ id: 50, sourceId: 10, targetId: 11, specId: 3 },
				],
				12: [{ id: 3, sourceId: 1, targetId: 12, specId: 1 }],
			},
			issues: {
				10: { id: 10, state: "Open" },
			},
			requests: [],
		};

		// 1. Initial frontier with Ticket A still Open: only Ticket A is ready
		const r1 = await readyIssues(makeCli(data), {
			project: "LivingMemory",
			blockingSpecIds: [3],
			verbose: true,
		});
		expect(r1.readyCount).toBe(1);
		expect(r1.issues.map((i: ReadyIssue) => i.number)).toEqual([10]);

		// 2. When Ticket A is Closed: Ticket B becomes unblocked and enters the frontier
		data.open = [MAP, TICKET_B, TICKET_C, EMPTY_MAP];
		data.issues = {
			10: { id: 10, state: "Closed" },
		};
		data.requests = [];

		const r2 = await readyIssues(makeCli(data), {
			project: "LivingMemory",
			blockingSpecIds: [3],
			verbose: true,
		});
		expect(r2.readyCount).toBe(1);
		expect(r2.issues.map((i: ReadyIssue) => i.number)).toEqual([11]);
	});
});
