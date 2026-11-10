/**
 * R2 #15 — global (no-project) list must complete "#N" urlHints to "path#N"
 * via ONE projects.list keyed by projectId; degradation adds a hint.
 * R2 #13 — default (non-verbose) get must carry the issue's custom `fields`.
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { afterAll, describe, expect, it } from "vitest";

process.env.PI_ONEDEV_SERVER = ""; // filled per-server below via makeCli
const { DirectOneDevClient } = await import(new URL("../dist/client.js", import.meta.url).pathname);
const { briefGlobalIssues } = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const { default: register } = await import(new URL("../dist/index.js", import.meta.url).pathname);

const ISSUES = [
	{ id: 101, number: 5, projectId: 7, title: "alpha five", state: "Open" },
	{ id: 102, number: 6, projectId: 9, title: "beta six", state: "Open" },
];
const PROJECTS = [
	{ id: 7, path: "alpha/one", name: "one" },
	{ id: 9, path: "beta/two", name: "two" },
];
const FIELDS = { Type: "Bug", Priority: "Normal", Assignees: null };

/** Mock OneDev: /issues list, /projects list+by-id, /issues/{id}/fields. */
function makeMock(opts: { projectsFail?: boolean; fieldsFail?: boolean } = {}) {
	let hits = 0;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const reply = (code: number, body: unknown) => {
			res.writeHead(code, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (!req.headers.authorization) {
			reply(401, { error: "unauthorized" });
			return;
		}
		if (url.pathname === "/~api/issues") {
			reply(200, ISSUES);
			return;
		}
		if (url.pathname === "/~api/projects") {
			hits += 1;
			if (opts.projectsFail) {
				reply(500, { error: "boom" });
				return;
			}
			reply(200, PROJECTS);
			return;
		}
		const m = /^\/~api\/projects\/(\d+)$/.exec(url.pathname);
		if (m) {
			reply(200, PROJECTS.find((p) => p.id === Number(m[1])) ?? PROJECTS[0]);
			return;
		}
		if (url.pathname === "/~api/issues/101/fields") {
			if (opts.fieldsFail) {
				reply(500, { error: "boom" });
				return;
			}
			reply(200, FIELDS);
			return;
		}
		reply(404, {});
	});
	return {
		hits: () => hits,
		start: () =>
			new Promise<string>((resolve) =>
				server.listen(0, "127.0.0.1", () => {
					const a = server.address();
					if (a === null || typeof a === "string") throw new Error("mock not ready");
					resolve(`http://127.0.0.1:${a.port}`);
				})
			),
		stop: () => server.close(),
	};
}

function makeCli(base: string) {
	return new DirectOneDevClient({ name: "tester", server: base, token: "mock-token-abcdef123456" });
}

describe("briefGlobalIssues (#15)", () => {
	it("completes urlHints to path#N for a mixed two-project global list with ONE projects.list", async () => {
		const mock = makeMock();
		const base = await mock.start();
		try {
			const r = await briefGlobalIssues(makeCli(base), ISSUES, null);
			expect(r.hint).toBeUndefined();
			expect(mock.hits()).toBe(1);
			expect(r.briefs[0].urlHint).toBe("alpha/one#5");
			expect(r.briefs[0].project).toBe("alpha/one");
			expect(r.briefs[1].urlHint).toBe("beta/two#6");
			expect(r.briefs[1].project).toBe("beta/two");
		} finally {
			mock.stop();
		}
	});

	it("degrades to #N urlHints plus an explicit hint when the mapping fails", async () => {
		const mock = makeMock({ projectsFail: true });
		const base = await mock.start();
		try {
			const r = await briefGlobalIssues(makeCli(base), ISSUES, null);
			expect(r.hint).toContain("projectPath#N");
			expect(r.briefs[0].urlHint).toBe("#5");
			expect(r.briefs[1].urlHint).toBe("#6");
		} finally {
			mock.stop();
		}
	});
});

// ---------------------------------------------------------------------------
// tool-level wiring: onedev_issues action=list / action=get over the same mock
// ---------------------------------------------------------------------------
interface ToolDef {
	name: string;
	execute?: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{
		content: [{ type: string; text: string }];
	}>;
}

function loadTool(): ToolDef {
	const defs: ToolDef[] = [];
	register({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	} as never);
	const def = defs.find((d) => d.name === "onedev_issue");
	if (!def || !def.execute) throw new Error("onedev_issue not registered");
	return def;
}

describe("onedev_issues tool surface (R2 #15/#13)", () => {
	const savedServer = process.env.PI_ONEDEV_TOKEN ? process.env.PI_ONEDEV_SERVER : undefined;
	const mock = makeMock();

	afterAll(() => mock.stop());

	it("action=list without project returns complete urlHints per issue", async () => {
		const base = await mock.start();
		process.env.PI_ONEDEV_TOKEN = "env-token-1234567890";
		process.env.PI_ONEDEV_SERVER = base;
		const out = await loadTool().execute("t", { action: "list" });
		const parsed = JSON.parse(out.content[0].text) as {
			returned: number;
			truncated: boolean;
			nextOffset: number | null;
			issues: { number: number; urlHint: string; project: string | null }[];
		};
		// #112：完整性三件套取代了冒充"总数"的 `total`（它的值只是返回条数）。
		expect(parsed.returned).toBe(2);
		expect(parsed.truncated).toBe(false);
		expect(parsed.nextOffset).toBeNull();
		expect(Object.keys(parsed)).not.toContain("total");
		expect(parsed.issues.find((i) => i.number === 5)?.urlHint).toBe("alpha/one#5");
		expect(parsed.issues.find((i) => i.number === 6)?.urlHint).toBe("beta/two#6");
	});

	it("action=get (default, non-verbose) carries custom fields", async () => {
		const out = await loadTool().execute("t", { action: "get", ref: "alpha/one#5" });
		const parsed = JSON.parse(out.content[0].text) as { fields?: Record<string, unknown> };
		expect(parsed.fields).toEqual(FIELDS);
	});

	it("cleanup env", () => {
		if (savedServer === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = savedServer;
		Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
	});
});
