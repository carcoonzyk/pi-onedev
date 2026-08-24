/**
 * Directional blocking semantics for onedev_ready (issue pi-onedev#2):
 * only INCOMING edges block — being the SOURCE of a Blocks edge (this issue
 * blocks someone else) must never make it not-ready. Closed neighbors never
 * block, regardless of side. Runs against built dist/.
 */
import { describe, expect, it } from "vitest";

type Client = InstanceType<typeof import("../dist/client.js")["OneDevClient"]>;

const { readyIssues } = await import(new URL("../dist/ready.js", import.meta.url).pathname);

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
		expect(r.issues.map((i) => i.number)).toEqual([1]);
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
		expect(r.issues.map((i) => i.number)).toEqual([1]);
	});
});
