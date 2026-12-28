/**
 * 施工测试（pi-onedev#266 / 决策 #255）：`onedev_build` 质量报告读面
 *   - `buildId` + `problems:{reportName, severityLevel?}` → `/tod/get-build-code-problems`
 *   - `buildId` + `tests:{reportName, artifactPath?}` → `/tod/get-build-unit-test-report`
 *
 * 只测公共契约：从已构建的 `dist/index.js` 真注册 → 真 execute → 真 UDS → 假上游
 * HTTP 服务，断言请求序列、查询参数、错误信封与响应结构原样透传；不绑内部函数名。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { installBusinessEnv } from "./support/business-runtime-fixture.js";
import { collectToolExecutors } from "./support/tool-surface-snapshot.js";

const executors = await collectToolExecutors(new URL("../dist/index.js", import.meta.url).href);

interface RecordedRequest {
	method: string;
	path: string;
	params: Map<string, string>;
}

type TodResult =
	| { kind: "json"; status: number; body: unknown }
	| { kind: "text"; status: number; body: string; contentType?: string };

interface MockOptions {
	build?: Record<string, unknown>;
	project?: Record<string, unknown>;
	tod?: (path: string, params: Map<string, string>) => TodResult;
}

interface MockServer {
	base: string;
	requests: RecordedRequest[];
	stop: () => Promise<void>;
}

const BUILD = { id: 42, number: 12, projectId: 7, status: "SUCCESSFUL", jobName: "ci" };
const PROJECT = { id: 7, path: "demo/proj", name: "proj" };

async function startMock(opts: MockOptions = {}): Promise<MockServer> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const params = new Map<string, string>();
		for (const [k, v] of url.searchParams.entries()) params.set(k, v);
		requests.push({ method: req.method ?? "", path: url.pathname, params });
		const sendJson = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (url.pathname === "/~api/builds") {
			sendJson(200, []);
			return;
		}
		const buildMatch = /^\/~api\/builds\/(\d+)$/.exec(url.pathname);
		if (buildMatch !== null) {
			const wanted = Number(buildMatch[1]);
			const build = opts.build ?? BUILD;
			if (Number(build.id) === wanted) sendJson(200, build);
			else sendJson(404, `Build not found: #${wanted}`);
			return;
		}
		const projectMatch = /^\/~api\/projects\/(\d+)$/.exec(url.pathname);
		if (projectMatch !== null) {
			const wanted = Number(projectMatch[1]);
			const project = opts.project ?? PROJECT;
			if (Number(project.id) === wanted) sendJson(200, project);
			else sendJson(404, `Project not found: ${wanted}`);
			return;
		}
		if (url.pathname.startsWith("/~api/tod/")) {
			if (opts.tod !== undefined) {
				const result = opts.tod(url.pathname, params);
				if (result.kind === "json") sendJson(result.status, result.body);
				else {
					res.writeHead(result.status, { "content-type": result.contentType ?? "text/plain" });
					res.end(result.body);
				}
				return;
			}
			sendJson(404, "unmocked tod route");
			return;
		}
		sendJson(404, `unmocked ${url.pathname}`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("mock not ready");
	const base = `http://127.0.0.1:${address.port}`;
	installBusinessEnv({ server: base });
	return {
		base,
		requests,
		stop: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

interface CallResult {
	text: string;
	payload: unknown;
	structured: unknown;
	envelope: { status?: string; code?: string; message?: string; hint?: string } | null;
}

async function callBuild(params: Record<string, unknown>): Promise<CallResult> {
	const execute = executors.get("onedev_build");
	if (execute === undefined) throw new Error("注册面里没有 onedev_build");
	const result = await execute("t", params);
	const text = result.content[0]?.text ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = null;
	}
	const envelope =
		parsed !== null &&
		typeof parsed === "object" &&
		!Array.isArray(parsed) &&
		(parsed as { status?: unknown }).status === "error"
			? (parsed as CallResult["envelope"])
			: null;
	return { text, payload: parsed, structured: result.structuredContent, envelope };
}

async function withMock<T>(opts: MockOptions, fn: (mock: MockServer) => Promise<T>): Promise<T> {
	const mock = await startMock(opts);
	try {
		return await fn(mock);
	} finally {
		await mock.stop();
	}
}

const PROBLEMS = [
	{ severity: "HIGH", message: "unused variable", file: "src/a.ts", beginLine: 3, endLine: 3 },
	{
		severity: "MEDIUM",
		message: "container issue",
		target: "nginx:latest",
		platform: "linux/amd64",
	},
];
const TEST_REPORT = {
	hasTestCaseDuration: true,
	testSuites: [{ name: "suite one", status: "FAILED", duration: 12 }],
	testCases: [
		{
			testSuite: "suite one",
			name: "case one",
			status: "FAILED",
			statusText: "boom",
			duration: 5,
			stdout: "details kept verbatim",
		},
	],
};

describe("#266 problems 形状：请求推导与透传", () => {
	it("buildId + problems 依次 GET /builds/{id}、/projects/{projectId}、/tod/get-build-code-problems（默认 severityLevel=LOW）", async () => {
		await withMock({ tod: () => ({ kind: "json", status: 200, body: PROBLEMS }) }, async (mock) => {
			const res = await callBuild({ buildId: 42, problems: { reportName: "lint" } });
			expect(res.envelope, `意外错误：${res.text}`).toBeNull();
			expect(res.payload).toEqual(PROBLEMS);
			expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
				"GET /~api/builds/42",
				"GET /~api/projects/7",
				"GET /~api/tod/get-build-code-problems",
			]);
			const tod = mock.requests[2];
			expect(tod.params.get("currentProject")).toBe("demo/proj");
			expect(tod.params.get("reference")).toBe("demo/proj#12");
			expect(tod.params.get("reportName")).toBe("lint");
			expect(tod.params.get("severityLevel")).toBe("LOW");
			expect([...tod.params.keys()].sort()).toEqual(
				["currentProject", "reference", "reportName", "severityLevel"].sort()
			);
		});
	});

	it("severityLevel 显式传入时原样作为查询参数", async () => {
		await withMock({ tod: () => ({ kind: "json", status: 200, body: PROBLEMS }) }, async (mock) => {
			const res = await callBuild({
				buildId: 42,
				problems: { reportName: "lint", severityLevel: "HIGH" },
			});
			expect(res.envelope, `意外错误：${res.text}`).toBeNull();
			expect(mock.requests[2]?.params.get("severityLevel")).toBe("HIGH");
			expect(res.payload).toEqual(PROBLEMS);
		});
	});

	it("severityLevel 非法值 ⇒ 零 HTTP VALIDATION", async () => {
		await withMock({ tod: () => ({ kind: "json", status: 200, body: PROBLEMS }) }, async (mock) => {
			const res = await callBuild({
				buildId: 42,
				problems: { reportName: "lint", severityLevel: "SEVERE" },
			});
			expect(mock.requests).toEqual([]);
			expect(res.envelope?.status).toBe("error");
			expect(res.envelope?.code).toBe("VALIDATION");
			expect(res.envelope?.message ?? "").toContain("severityLevel");
		});
	});

	it("problems 缺 buildId 或 reportName ⇒ 零 HTTP VALIDATION", async () => {
		await withMock({ tod: () => ({ kind: "json", status: 200, body: PROBLEMS }) }, async (mock) => {
			const noBuild = await callBuild({ problems: { reportName: "lint" } });
			expect(noBuild.envelope?.code).toBe("VALIDATION");
			expect(noBuild.envelope?.message ?? "").toContain("buildId");

			const noReport = await callBuild({ buildId: 42, problems: {} });
			expect(noReport.envelope?.code).toBe("VALIDATION");
			expect(noReport.envelope?.message ?? "").toContain("reportName");
			expect(mock.requests).toEqual([]);
		});
	});
});

describe("#266 tests 形状：请求推导与结构原样透传", () => {
	it("buildId + tests 依次 GET /builds/{id}、/projects/{projectId}、/tod/get-build-unit-test-report，原结构逐字段保留", async () => {
		await withMock(
			{ tod: () => ({ kind: "json", status: 200, body: TEST_REPORT }) },
			async (mock) => {
				const res = await callBuild({ buildId: 42, tests: { reportName: "unit" } });
				expect(res.envelope, `意外错误：${res.text}`).toBeNull();
				expect(res.payload).toEqual(TEST_REPORT);
				expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
					"GET /~api/builds/42",
					"GET /~api/projects/7",
					"GET /~api/tod/get-build-unit-test-report",
				]);
				const tod = mock.requests[2];
				expect(tod.params.get("currentProject")).toBe("demo/proj");
				expect(tod.params.get("reference")).toBe("demo/proj#12");
				expect(tod.params.get("reportName")).toBe("unit");
				expect(tod.params.has("artifactPath")).toBe(false);
				expect([...tod.params.keys()].sort()).toEqual(
					["currentProject", "reference", "reportName"].sort()
				);
			}
		);
	});

	it("artifactPath 提供时进入查询参数，文本附件按 UTF-8 原样返回（不解析为 JSON 报告）", async () => {
		const XML =
			'\n<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="单测" tests="1">\n  <testcase name="case one"/>\n</testsuite>\n';
		await withMock(
			{
				tod: () => ({
					kind: "text",
					status: 200,
					body: XML,
					contentType: "application/xml",
				}),
			},
			async (mock) => {
				const res = await callBuild({
					buildId: 42,
					tests: { reportName: "unit", artifactPath: "artifacts/junit/report.xml" },
				});
				expect(res.envelope, `意外错误：${res.text}`).toBeNull();
				expect(mock.requests[2]?.params.get("artifactPath")).toBe("artifacts/junit/report.xml");
				expect(res.payload).toBe(XML);
			}
		);
	});

	it("tests 缺 buildId 或 reportName ⇒ 零 HTTP VALIDATION", async () => {
		await withMock(
			{ tod: () => ({ kind: "json", status: 200, body: TEST_REPORT }) },
			async (mock) => {
				const noBuild = await callBuild({ tests: { reportName: "unit" } });
				expect(noBuild.envelope?.code).toBe("VALIDATION");
				const noReport = await callBuild({ buildId: 42, tests: {} });
				expect(noReport.envelope?.code).toBe("VALIDATION");
				expect(mock.requests).toEqual([]);
			}
		);
	});
});

describe("#266 混形与既有形状互斥（零 HTTP VALIDATION）", () => {
	const cases: Array<{ name: string; params: Record<string, unknown>; keys: string[] }> = [
		{
			name: "problems + tests",
			params: {
				buildId: 42,
				problems: { reportName: "lint" },
				tests: { reportName: "unit" },
			},
			keys: ["problems", "tests"],
		},
		{
			name: "buildLogs + problems",
			params: {
				buildId: 42,
				buildLogs: true,
				problems: { reportName: "lint" },
			},
			keys: ["buildLogs", "problems"],
		},
		{
			name: "buildLogs + tests",
			params: {
				buildId: 42,
				buildLogs: true,
				tests: { reportName: "unit" },
			},
			keys: ["buildLogs", "tests"],
		},
		{
			name: "problems + query",
			params: { buildId: 42, query: "foo", problems: { reportName: "lint" } },
			keys: ["problems", "query"],
		},
		{
			name: "problems + limit",
			params: { buildId: 42, limit: 5, problems: { reportName: "lint" } },
			keys: ["problems", "limit"],
		},
		{
			name: "tests + query",
			params: { buildId: 42, query: "foo", tests: { reportName: "unit" } },
			keys: ["tests", "query"],
		},
		{
			name: "tests + limit",
			params: { buildId: 42, limit: 5, tests: { reportName: "unit" } },
			keys: ["tests", "limit"],
		},
	];

	for (const c of cases) {
		it(`${c.name} 同传 ⇒ VALIDATION 点名冲突键且零 HTTP`, async () => {
			await withMock(
				{ tod: () => ({ kind: "json", status: 200, body: PROBLEMS }) },
				async (mock) => {
					const res = await callBuild(c.params);
					expect(mock.requests).toEqual([]);
					expect(res.envelope?.status).toBe("error");
					expect(res.envelope?.code).toBe("VALIDATION");
					const message = res.envelope?.message ?? "";
					for (const key of c.keys) expect(message).toContain(key);
				}
			);
		});
	}
});

describe("#266 /tod 失败透传 + 路由缺失 hint", () => {
	it("服务端业务错误（404 report not found）原样保留消息与 code，且不误报路由缺失 hint", async () => {
		await withMock(
			{
				tod: () => ({
					kind: "text",
					status: 404,
					body: "Code problem report not found: lint",
				}),
			},
			async () => {
				const res = await callBuild({ buildId: 42, problems: { reportName: "lint" } });
				expect(res.envelope?.code).toBe("NOT_FOUND");
				expect(res.envelope?.message ?? "").toContain("Code problem report not found: lint");
				expect(res.envelope?.hint ?? "").not.toContain("/tod 端点不可用");
			}
		);
	});

	it("服务端 403 原样透传（AUTH + 消息）", async () => {
		await withMock(
			{
				tod: () => ({
					kind: "text",
					status: 403,
					body: "No permission to access report: secret",
				}),
			},
			async () => {
				const res = await callBuild({ buildId: 42, problems: { reportName: "secret" } });
				expect(res.envelope?.code).toBe("AUTH");
				expect(res.envelope?.message ?? "").toContain("No permission to access report: secret");
			}
		);
	});

	it("路由缺失 404（纯文本裸 HTTP 404 Not Found）⇒ NOT_FOUND + /tod 不可用 hint", async () => {
		await withMock(
			{ tod: () => ({ kind: "text", status: 404, body: "HTTP 404 Not Found" }) },
			async () => {
				const res = await callBuild({ buildId: 42, tests: { reportName: "unit" } });
				expect(res.envelope?.code).toBe("NOT_FOUND");
				expect(res.envelope?.message ?? "").toContain("HTTP 404 Not Found");
				expect(res.envelope?.hint ?? "").toContain("/tod 端点不可用（OneDev 可能升级移除）");
			}
		);
	});

	it("HTML 404 响应体不误判为路由缺失（受控匹配：仅纯文本裸 404 附 hint）", async () => {
		await withMock(
			{
				tod: () => ({
					kind: "text",
					status: 404,
					body: "<html><body><h1>404 Not Found</h1></body></html>",
					contentType: "text/html",
				}),
			},
			async () => {
				const res = await callBuild({ buildId: 42, problems: { reportName: "lint" } });
				expect(res.envelope?.code).toBe("NOT_FOUND");
				expect(res.envelope?.message ?? "").toContain("404 Not Found");
				expect(res.envelope?.hint ?? "").not.toContain("/tod 端点不可用");
			}
		);
	});

	it("路由缺失 405（Method Not Allowed）⇒ 附 /tod 不可用 hint", async () => {
		await withMock(
			{ tod: () => ({ kind: "text", status: 405, body: "HTTP 405 Method Not Allowed" }) },
			async () => {
				const res = await callBuild({ buildId: 42, problems: { reportName: "lint" } });
				expect(res.envelope?.message ?? "").toContain("HTTP 405 Method Not Allowed");
				expect(res.envelope?.hint ?? "").toContain("/tod 端点不可用（OneDev 可能升级移除）");
			}
		);
	});

	it("build 推导失败（GET /builds/{id} 404）不发起 /tod 请求", async () => {
		await withMock({}, async (mock) => {
			const res = await callBuild({ buildId: 999, problems: { reportName: "lint" } });
			expect(res.envelope?.code).toBe("NOT_FOUND");
			expect(res.envelope?.message ?? "").toContain("Build not found");
			expect(mock.requests.map((r) => r.path)).toEqual(["/~api/builds/999"]);
		});
	});
});

describe("#266 既有形状回归（空调用=列表，buildId=单条）", () => {
	it("空调用仍走列表 GET /builds（带分页参数）", async () => {
		await withMock({}, async (mock) => {
			const res = await callBuild({ limit: 1 });
			expect(res.envelope, `意外错误：${res.text}`).toBeNull();
			expect(mock.requests[0]?.path).toBe("/~api/builds");
			expect(mock.requests[0]?.method).toBe("GET");
		});
	});

	it("buildId 无开关仍走单条 GET /builds/{id}（并反查 projectPath）", async () => {
		await withMock({}, async (mock) => {
			const res = await callBuild({ buildId: 42 });
			expect(res.envelope, `意外错误：${res.text}`).toBeNull();
			expect(payloadNumber(res.payload)).toBe(12);
			expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
				"GET /~api/builds/42",
				"GET /~api/projects/7",
			]);
		});
	});
});

function payloadNumber(payload: unknown): unknown {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	return (payload as { number?: unknown }).number;
}
