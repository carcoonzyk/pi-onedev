/**
 * Issue #4 — dual-space reference resolution.
 *
 * Two numbering spaces collide in practice: create/get responses carry the
 * GLOBAL internal id, while refs like "projectPath#number" address the
 * PER-PROJECT number space. Covered paths:
 *  1. number-space miss -> reverse-lookup once as global internal id;
 *     same-project hit proceeds transparently and annotates `resolvedBy`
 *  2. cross-project id hit refuses silent retargeting (suspected-id-misuse copy)
 *  3. absent from both spaces -> per-project not-found copy
 *  4. bare "#N"/"N" without project -> id-space hit, else candidate listing
 *  5. malformed ref -> format copy
 * All error wording is constructed centrally in src/errors.ts.
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { closeIssue, resolveIssue } = await import(
	new URL("../dist/issues.js", import.meta.url).pathname
);

interface MockState {
	idLookups: number[];
	projectLookups: number[];
}

const PROJECTS: { id: number; path: string }[] = [
	{ id: 1, path: "pi-graphmem" },
	{ id: 2, path: "other-proj" },
];

// Global internal id 97 is pi-graphmem#31; number 5 exists in TWO projects.
const ISSUES: { id: number; number: number; projectId: number; title: string; state: string }[] = [
	{ id: 97, number: 31, projectId: 1, title: "real thirty-one", state: "Open" },
	{ id: 11, number: 5, projectId: 1, title: "five in graphmem", state: "Open" },
	{ id: 22, number: 5, projectId: 2, title: "five in other", state: "Open" },
];

function makeMock(state: MockState): Promise<{ server: http.Server }> {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (!req.headers.authorization || req.headers.authorization === "Basic Og==") {
			reply(401, { error: "unauthorized" });
			return;
		}
		if (url.pathname === "/~api/users/me") {
			reply(200, { id: 1, name: "alice" });
			return;
		}
		const proj = /^\/~api\/projects(?:\/(\d+))?$/.exec(url.pathname);
		if (proj && req.method === "GET") {
			if (proj[1]) {
				state.projectLookups.push(Number(proj[1]));
				const p = PROJECTS.find((pr) => pr.id === Number(proj[1]));
				if (p) reply(200, { ...p, name: p.path });
				else reply(404, {});
				return;
			}
			reply(
				200,
				PROJECTS.map((p) => ({ ...p, name: p.path }))
			);
			return;
		}
		if (url.pathname === "/~api/issues" && req.method === "GET") {
			const q = url.searchParams.get("query") ?? "";
			let rows = [...ISSUES];
			for (const m of q.matchAll(/"([A-Za-z]+)"\s+is\s+"((?:[^"\\]|\\.)*)"/g)) {
				const [, field, value] = m;
				if (field === "Project")
					rows = rows.filter(
						(i) => PROJECTS.find((p) => p.id === i.projectId)?.path === value.replace(/\\"/g, '"')
					);
				else if (field === "Number") rows = rows.filter((i) => i.number === Number(value));
			}
			const offset = Number(url.searchParams.get("offset")) || 0;
			const count = Number(url.searchParams.get("count")) || 100;
			reply(200, rows.slice(offset, offset + count));
			return;
		}
		const issue = /^\/~api\/issues\/(\d+)$/.exec(url.pathname);
		if (issue && req.method === "GET") {
			state.idLookups.push(Number(issue[1]));
			const row = ISSUES.find((i) => i.id === Number(issue[1]));
			if (row) reply(200, row);
			else reply(404, {});
			return;
		}
		if (/^\/~api\/issues\/\d+\/state-transitions$/.test(url.pathname) && req.method === "POST") {
			reply(200, {});
			return;
		}
		reply(404, {});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server })));
}

async function withMock<T>(
	fn: (cli: InstanceType<typeof DirectOneDevClient>, state: MockState) => Promise<T>
): Promise<T> {
	const state: MockState = { idLookups: [], projectLookups: [] };
	const { server } = await makeMock(state);
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("mock server not ready");
		const cli = await startBusinessClient({ server: `http://127.0.0.1:${address.port}` });
		return await fn(cli, state);
	} finally {
		await stopServer(server);
	}
}

describe("dual-space reference resolution (#4)", () => {
	it("falls back to global internal id within the SAME project and annotates resolvedBy", async () => {
		await withMock(async (cli, state) => {
			const wire = await resolveIssue(cli, "pi-graphmem#97");
			expect(wire.number).toBe(31); // converted to the REAL per-project number
			expect(wire.id).toBe(97);
			expect(wire.resolvedBy).toBe("id 97 -> pi-graphmem#31");
			expect(state.idLookups).toContain(97); // reverse lookup really happened
		});
	});

	it("refuses silent retargeting when the internal id belongs to ANOTHER project", async () => {
		await withMock(async (cli) => {
			await expect(resolveIssue(cli, "other-proj#97")).rejects.toThrow(/疑似误用全局内部 id/);
			await expect(resolveIssue(cli, "other-proj#97")).rejects.toThrow(/pi-graphmem#31/);
		});
	});

	it("reports per-project not-found when BOTH spaces miss", async () => {
		await withMock(async (cli, state) => {
			await expect(resolveIssue(cli, "pi-graphmem#55")).rejects.toThrow(
				/编号 55 在项目 pi-graphmem 中不存在/
			);
			expect(state.idLookups).toContain(55); // id space was tried before giving up
		});
	});

	it("resolves bare '#N'/N through the id space when no project is given", async () => {
		await withMock(async (cli) => {
			for (const ref of ["#97", "97"]) {
				const wire = await resolveIssue(cli, ref);
				expect(wire.number).toBe(31);
				expect(wire.resolvedBy).toBe("id 97 -> pi-graphmem#31");
			}
		});
	});

	it("lists candidate projects for an ambiguous bare number instead of only teaching format", async () => {
		await withMock(async (cli) => {
			const err = await resolveIssue(cli, "#5").catch((e: Error) => e.message);
			expect(err).toContain("未指定 project");
			expect(err).toContain("pi-graphmem#5");
			expect(err).toContain("other-proj#5");
		});
	});

	it("keeps the format-tier message for malformed references", async () => {
		await withMock(async (cli) => {
			await expect(resolveIssue(cli, "not-a-ref")).rejects.toThrow(/工单引用格式非法/);
			await expect(resolveIssue(cli, "not-a-ref")).rejects.toThrow(/projectPath#number/);
		});
	});

	it("closeIssue through the fallback reports the REAL number plus resolvedBy", async () => {
		await withMock(async (cli) => {
			// vNext D.2: batch close — the single ref's brief rides results[0].
			const batch = await closeIssue(cli, ["pi-graphmem#97"]);
			expect(batch.succeeded).toBe(1);
			const r = batch.results[0] as Record<string, unknown>;
			expect(r.number).toBe(31);
			expect(r.toState).toBe("Closed");
			expect(r.resolvedBy).toBe("id 97 -> pi-graphmem#31");
		});
	});
});
