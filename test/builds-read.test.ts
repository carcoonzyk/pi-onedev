/**
 * onedev_build 读面契约（pi-onedev#263 = #259 projectPath 反查 + #260 jobs 形状）。
 *
 * 判据全部穿过注册面：真 import `dist/index.js` → 真 registerTool → 真 execute →
 * 真 HTTP（127.0.0.1 假上游）。断言落在返回信封与**服务端实际请求序列**上：
 *  - `GET /builds` 行按 `projectId` 解析，`briefBuild.projectPath` 由 `GET /projects/{id}`
 *    反查填真值；单次调用内 distinct projectId 去重，不跨调用缓存；
 *  - `jobs:{project, ref?}`：files(base64) → 解码 → POST /tod/check-build-spec 规范化 →
 *    扫 `jobs[].name`；ref 缺省走 default-branch；无 buildspec ⇒ NOT_FOUND；
 *  - 与 buildId / buildLogs / 列表形状（query/limit）同传 ⇒ 零 HTTP VALIDATION。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

import { installBusinessEnv } from "./support/business-runtime-fixture.js";
import { collectToolExecutors } from "./support/tool-surface-snapshot.js";

const executors = await collectToolExecutors(new URL("../dist/index.js", import.meta.url).href);

interface SeenRequest {
	method: string;
	path: string;
	query: string;
	body: string;
	contentType: string;
}

interface MockServer {
	base: string;
	requests: SeenRequest[];
	stop: () => Promise<void>;
}

type Handler = (req: SeenRequest, res: http.ServerResponse) => boolean | Promise<boolean>;

async function startMock(handler: Handler): Promise<MockServer> {
	const requests: SeenRequest[] = [];
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const seen: SeenRequest = {
			method: req.method ?? "",
			path: url.pathname,
			query: url.search,
			body: Buffer.concat(chunks).toString("utf8"),
			contentType: String(req.headers["content-type"] ?? ""),
		};
		requests.push(seen);
		if (!req.headers.authorization) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		const handled = await handler(seen, res);
		if (!handled) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: `unmocked ${seen.method} ${seen.path}` }));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${address.port}`,
		requests,
		stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function replyJson(res: http.ServerResponse, status: number, body: unknown): true {
	json(res, status, body);
	return true;
}

async function callBuild(
	params: Record<string, unknown>
): Promise<{ payload: Record<string, unknown>; text: string }> {
	const execute = executors.get("onedev_build");
	if (execute === undefined) throw new Error("注册面里没有 onedev_build");
	const res = await execute("t", params);
	const text = res.content[0]?.text ?? "";
	return { payload: JSON.parse(text) as Record<string, unknown>, text };
}

const BUILDSPEC = `version: 1
jobs:
- name: build
  steps:
  - type: CommandStep
    name: nested-step
- name: test
  steps: []
`;

const NORMALIZED = `version: 1
jobs:
- name: build
  steps:
  - type: CommandStep
    name: nested-step
- name: test
  steps: []
`;

describe("projectPath 反查（#259）", () => {
	it("列表：projectId → GET /projects/{id} 填真值，单次调用内按 projectId 去重", async () => {
		const srv = await startMock((req, res) => {
			if (req.method === "GET" && req.path === "/~api/builds") {
				const offset = Number(new URLSearchParams(req.query).get("offset") ?? 0);
				if (offset > 0) return replyJson(res, 200, []);
				json(res, 200, [
					{ id: 1, number: 1, status: "SUCCESSFUL", projectId: 11, jobName: "build" },
					{ id: 2, number: 2, status: "FAILED", projectId: 22, jobName: "test" },
					{ id: 3, number: 3, status: "RUNNING", projectId: 11, jobName: "build" },
				]);
				return true;
			}
			if (req.method === "GET" && req.path === "/~api/projects/11") {
				return replyJson(res, 200, { id: 11, name: "alpha", path: "demo/alpha" });
			}
			if (req.method === "GET" && req.path === "/~api/projects/22") {
				return replyJson(res, 200, { id: 22, name: "beta", path: "demo/beta" });
			}
			return false;
		});
		installBusinessEnv({ server: srv.base });
		try {
			const { payload } = await callBuild({ limit: 10 });
			const builds = payload.builds as Array<Record<string, unknown>>;
			expect(builds.map((b) => b.projectPath)).toEqual(["demo/alpha", "demo/beta", "demo/alpha"]);
			const projectLookups = srv.requests
				.filter((r) => r.path.startsWith("/~api/projects/"))
				.map((r) => r.path);
			expect(projectLookups).toEqual(["/~api/projects/11", "/~api/projects/22"]);
			expect(srv.requests[0]?.path).toBe("/~api/builds");
		} finally {
			await srv.stop();
		}
	});

	it("单条：projectId 反查填 projectPath；不跨调用缓存（两次调用两次反查）", async () => {
		const srv = await startMock((req, res) => {
			if (req.method === "GET" && req.path === "/~api/builds/42") {
				return replyJson(res, 200, {
					id: 42,
					number: 7,
					status: "SUCCESSFUL",
					projectId: 33,
					jobName: "build",
					finishDate: "2026-01-01T00:00:00Z",
				});
			}
			if (req.method === "GET" && req.path === "/~api/projects/33") {
				return replyJson(res, 200, { id: 33, name: "gamma", path: "demo/gamma" });
			}
			return false;
		});
		installBusinessEnv({ server: srv.base });
		try {
			const first = await callBuild({ buildId: 42 });
			const second = await callBuild({ buildId: 42 });
			expect(first.payload.projectPath).toBe("demo/gamma");
			expect(second.payload.projectPath).toBe("demo/gamma");
			const lookups = srv.requests.filter((r) => r.path === "/~api/projects/33");
			expect(lookups).toHaveLength(2);
			expect(srv.requests.map((r) => r.path)).toEqual([
				"/~api/builds/42",
				"/~api/projects/33",
				"/~api/builds/42",
				"/~api/projects/33",
			]);
		} finally {
			await srv.stop();
		}
	});
});

describe("jobs 形状（#260）", () => {
	function jobsMock(opts: {
		ref?: string;
		filesStatus?: number;
		normalized?: string;
	}): Handler {
		return (req, res) => {
			if (req.method === "GET" && req.path === "/~api/projects") {
				return replyJson(res, 200, [{ id: 7, name: "proj", path: "demo/proj" }]);
			}
			if (req.method === "GET" && req.path === "/~api/repositories/7/default-branch") {
				json(res, 200, opts.ref ?? "main");
				return true;
			}
			if (req.method === "GET" && req.path === "/~api/repositories/7/files") {
				if (opts.filesStatus !== undefined) {
					json(res, opts.filesStatus, { error: "Unable to find blob path" });
					return true;
				}
				json(res, 200, {
					path: ".onedev-buildspec.yml",
					sha: "abc",
					base64Content: Buffer.from(BUILDSPEC, "utf8").toString("base64"),
					size: Buffer.byteLength(BUILDSPEC),
					isPartial: false,
				});
				return true;
			}
			if (req.method === "POST" && req.path === "/~api/tod/check-build-spec") {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end(opts.normalized ?? NORMALIZED);
				return true;
			}
			return false;
		};
	}

	it("成功：files(base64) 解码 → check-build-spec 规范化 → 扫 jobs[].name（ref 缺省走 default-branch）", async () => {
		const srv = await startMock(jobsMock({}));
		installBusinessEnv({ server: srv.base });
		try {
			const { payload } = await callBuild({ jobs: { project: "demo/proj" } });
			expect(payload).toEqual({
				project: "demo/proj",
				ref: "main",
				jobs: [{ name: "build" }, { name: "test" }],
			});
			const trace = srv.requests.map((r) => `${r.method} ${r.path}${r.query}`);
			expect(trace).toEqual([
				"GET /~api/projects?offset=0&count=100",
				"GET /~api/repositories/7/default-branch",
				"GET /~api/repositories/7/files?revision=main&file=.onedev-buildspec.yml",
				"POST /~api/tod/check-build-spec?project=demo%2Fproj",
			]);
			const post = srv.requests.at(-1);
			expect(post?.body).toBe(BUILDSPEC);
			expect(post?.contentType).toContain("text/plain");
			const files = srv.requests.find((r) => r.path === "/~api/repositories/7/files");
			expect(new URLSearchParams(files?.query).get("revision")).toBe("main");
			expect(new URLSearchParams(files?.query).get("file")).toBe(".onedev-buildspec.yml");
		} finally {
			await srv.stop();
		}
	});

	it("显式 ref：跳过 default-branch，files 用该 ref", async () => {
		const srv = await startMock(jobsMock({ ref: "unused" }));
		installBusinessEnv({ server: srv.base });
		try {
			const { payload } = await callBuild({
				jobs: { project: "demo/proj", ref: "feature/x" },
			});
			expect(payload.ref).toBe("feature/x");
			const trace = srv.requests.map((r) => `${r.method} ${r.path}${r.query}`);
			expect(trace).toEqual([
				"GET /~api/projects?offset=0&count=100",
				"GET /~api/repositories/7/files?revision=feature%2Fx&file=.onedev-buildspec.yml",
				"POST /~api/tod/check-build-spec?project=demo%2Fproj",
			]);
			expect(srv.requests.some((r) => r.path.endsWith("/default-branch"))).toBe(false);
		} finally {
			await srv.stop();
		}
	});

	it("无 buildspec ⇒ NOT_FOUND 并提示 .onedev-buildspec.yml", async () => {
		const srv = await startMock(jobsMock({ filesStatus: 404 }));
		installBusinessEnv({ server: srv.base });
		try {
			const { payload } = await callBuild({ jobs: { project: "demo/proj" } });
			expect(payload.status).toBe("error");
			expect(payload.code).toBe("NOT_FOUND");
			expect(`${String(payload.message)} ${String(payload.hint ?? "")}`).toContain(
				".onedev-buildspec.yml"
			);
			expect(srv.requests.some((r) => r.path === "/~api/tod/check-build-spec")).toBe(false);
		} finally {
			await srv.stop();
		}
	});

	it("与 buildId / buildLogs / query / limit 同传 ⇒ 零 HTTP VALIDATION", async () => {
		const conflicts: Array<Record<string, unknown>> = [
			{ buildId: 1 },
			{ buildId: 1, buildLogs: true },
			{ query: "status = SUCCESSFUL" },
			{ limit: 5 },
			{ trigger: { project: "demo/proj", ref: "main", job: "test" } },
		];
		for (const extra of conflicts) {
			const srv = await startMock(() => false);
			installBusinessEnv({ server: srv.base });
			try {
				const { payload, text } = await callBuild({
					jobs: { project: "demo/proj" },
					...extra,
				});
				expect(payload.status, text).toBe("error");
				expect(payload.code, text).toBe("VALIDATION");
				const message = String(payload.message ?? "");
				expect(message).toContain("jobs");
				for (const key of Object.keys(extra)) expect(message).toContain(key);
				expect(message).toMatch(/冲突|不能同传|互斥/);
				expect(srv.requests, "混形必须在任何上游请求之前被拒").toEqual([]);
			} finally {
				await srv.stop();
			}
		}
	});
});
