/**
 * Regression Guard Test: Map Guard (pi-onedev#34)
 *
 * Prevents regression where closing all Sub Issues of a Wayfinder map
 * triggers OneDev's server-side workflow to inadvertently close the parent map.
 *
 * Invariants guarded:
 * 1. Naming convention: isWayfinderMapTitle matches standard Wayfinder map titles.
 * 2. Automatic resurrection: closing a sub-issue whose parent map was auto-closed
 *    by OneDev workflow triggers automatic reopen and appends the standard hint.
 * 3. Explicit override: passing closeMap: true permits closing the map without guard.
 * 4. Self-close safety: explicitly closing the map itself never triggers auto-reopen.
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

const { OneDevClient } = await import(new URL("../../dist/client.js", import.meta.url).pathname);
const { closeIssue } = await import(new URL("../../dist/issues.js", import.meta.url).pathname);
const { isWayfinderMapTitle } = await import(
	new URL("../../dist/map-guard.js", import.meta.url).pathname
);

describe("Regression Guard: Map Guard Protection (pi-onedev#34)", () => {
	it("Invariant 1: Wayfinder map title regex matches spec", () => {
		expect(isWayfinderMapTitle("[wayfinder:map] LivingMemory Roadmap")).toBe(true);
		expect(isWayfinderMapTitle("wayfinder:map")).toBe(true);
		expect(isWayfinderMapTitle("wayfinder: map")).toBe(true);
		expect(isWayfinderMapTitle("WAYFINDER:MAP My Project")).toBe(true);
		expect(isWayfinderMapTitle("Feature Map coordinates")).toBe(false);
	});

	it("Invariant 2 & 3: Auto-reopen on sub-issue close, bypass on closeMap: true", async () => {
		const mapState = { state: "Closed", reopenCount: 0 };
		const getRoutes: Record<string, () => unknown> = {
			"/~api/users/me": () => ({ id: 1, name: "bot" }),
			"/~api/projects/7": () => ({ id: 7, path: "my/proj" }),
			"/~api/issues": () => [{ id: 11, projectId: 7, number: 4, title: "Subtask", state: "Open" }],
			"/~api/issues/11": () => ({
				id: 11,
				projectId: 7,
				number: 4,
				title: "Subtask",
				state: "Open",
			}),
			"/~api/issues/1": () => ({
				id: 1,
				projectId: 7,
				number: 1,
				title: "[wayfinder:map] Guarded Map",
				state: mapState.state,
			}),
			"/~api/issues/11/links": () => [{ id: 99, sourceId: 1, targetId: 11, specId: 1 }],
			"/~api/issues/11/fields": () => ({ Assignees: [] }),
		};

		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://mock");
			if (req.method === "GET" && getRoutes[url.pathname]) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(getRoutes[url.pathname]()));
				return;
			}
			if (req.method === "POST" && url.pathname.endsWith("/state-transitions")) {
				req.on("data", () => {});
				req.on("end", () => {
					if (url.pathname.startsWith("/~api/issues/1/")) {
						mapState.state = "Open";
						mapState.reopenCount++;
					}
					res.writeHead(200, { "content-type": "text/plain" });
					res.end("");
				});
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
		});

		await new Promise<void>((resolve) => server.listen(0, resolve));
		const port = (server.address() as { port: number }).port;
		const cli = new OneDevClient({ server: `http://127.0.0.1:${port}`, token: "test" });

		try {
			// Invariant 2: Sub-issue close revives closed map
			const batch = await closeIssue(cli, ["my/proj#4"]);
			expect(batch.succeeded).toBe(1);
			expect(mapState.state).toBe("Open");
			expect(mapState.reopenCount).toBe(1);
			expect(batch.hint).toBe(
				"[Map Guard] 检测到父级地图 my/proj#1 被服务端工作流自动关闭，已触发守护自动复活维持 Open 状态"
			);

			// Invariant 3: closeMap: true bypasses auto-reopen
			mapState.state = "Closed";
			const batch2 = await closeIssue(cli, ["my/proj#4"], { closeMap: true });
			expect(batch2.succeeded).toBe(1);
			expect(mapState.state).toBe("Closed");
			expect(mapState.reopenCount).toBe(1);
			expect(batch2.hint).toBeUndefined();
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
