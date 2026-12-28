/**
 * 判据：`onedev_build` 的触发子形状 `trigger:{…}`（pi-onedev#264 = #253 决议落地）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这样断言
 * ---------------------------------------------------------------------------
 * 1. 两形态的 wire 体由**服务端源码**钉死（JobRunResource + JobRunOnCommit /
 *    JobRunOnPullRequest）：抽象 `JobRun` 走 Jackson 默认类型属性 ⇒ 必须带
 *    `@type`；`params` 是 `Map<String,List<String>>`（值必须是数组）；`reason`
 *    `@NotEmpty`；OnCommit 的 `refName` 必须以 `refs/` 开头。
 * 2. 因此断言落在 mock server 捕获的**方法 + 路径 + 请求体逐字段**上，而不是
 *    "函数被调用过"：`commit` 缺省时的 branch/tag head 反查也是独立请求。
 * 3. 非法 params 与混形必须在**任何上游请求之前**被拒（`requests` 为空的服务端事实）。
 * 4. 空调用/`buildId` 的既有形状是负控：加子形状不得把它们改坏。
 */
import http from "node:http";
import { describe, expect, it } from "vitest";

import { installBusinessEnv, stopServer } from "./support/business-runtime-fixture.js";
import { collectToolExecutors } from "./support/tool-surface-snapshot.js";

const executors = await collectToolExecutors(new URL("../dist/index.js", import.meta.url).href);
const executeBuild = executors.get("onedev_build");
if (executeBuild === undefined) throw new Error("注册面缺少 onedev_build");

const PROJECT_ID = 7;
const HEAD = "1111111111111111111111111111111111111111";
const TAG_HEAD = "2222222222222222222222222222222222222222";
const BUILD_ID = 321;

interface Captured {
	method: string;
	path: string;
	query: string;
	body: unknown;
	rawBody: string;
}

interface MockWorld {
	requests: Captured[];
	respondPost: (payload: unknown) => void;
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(payload));
}

async function withMock(fn: (world: MockWorld) => Promise<void>): Promise<void> {
	const requests: Captured[] = [];
	let postPayload: unknown = BUILD_ID;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			let body: unknown;
			if (rawBody.length > 0) {
				try {
					body = JSON.parse(rawBody) as unknown;
				} catch {
					body = rawBody;
				}
			}
			const method = req.method ?? "";
			requests.push({ method, path: url.pathname, query: url.search, body, rawBody });

			if (method === "POST" && url.pathname === "/~api/job-runs") {
				json(res, 200, postPayload);
				return;
			}
			if (method === "GET" && url.pathname === "/~api/projects/ids/demo/proj") {
				json(res, 200, PROJECT_ID);
				return;
			}
			if (method === "GET" && url.pathname === `/~api/repositories/${PROJECT_ID}/branches/main`) {
				json(res, 200, { refName: "refs/heads/main", commitHash: HEAD });
				return;
			}
			if (method === "GET" && url.pathname === `/~api/repositories/${PROJECT_ID}/tags/v1.0.0`) {
				json(res, 200, { refName: "refs/tags/v1.0.0", commitHash: TAG_HEAD });
				return;
			}
			if (method === "GET" && url.pathname === "/~api/builds") {
				json(res, 200, []);
				return;
			}
			if (method === "GET" && url.pathname === "/~api/builds/9") {
				json(res, 200, { id: 9, number: 1, status: "SUCCESSFUL", projectId: PROJECT_ID });
				return;
			}
			if (method === "GET" && url.pathname === `/~api/projects/${PROJECT_ID}`) {
				json(res, 200, { id: PROJECT_ID, name: "proj", path: "demo/proj" });
				return;
			}
			json(res, 404, { error: "unmocked", path: url.pathname });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("mock not ready");
	installBusinessEnv({ server: `http://127.0.0.1:${address.port}` });
	try {
		await fn({
			requests,
			respondPost: (payload) => {
				postPayload = payload;
			},
		});
	} finally {
		await stopServer(server);
	}
}

async function call(params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await executeBuild("t", params);
	return JSON.parse(res.content[0]?.text ?? "") as Record<string, unknown>;
}

describe("onedev_build trigger · OnCommit 形态", () => {
	it(
		"project 路径换 projectId、ref 规范化为 refs/heads/…、commit 缺省反查 branch head、reason 默认",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const out = await call({
					trigger: { project: "demo/proj", ref: "main", job: "unit-test" },
				});
				expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
					"GET /~api/projects/ids/demo/proj",
					`GET /~api/repositories/${PROJECT_ID}/branches/main`,
					"POST /~api/job-runs",
				]);
				const post = world.requests.at(-1);
				expect(post?.body).toEqual({
					"@type": "JobRunOnCommit",
					projectId: PROJECT_ID,
					commitHash: HEAD,
					refName: "refs/heads/main",
					jobName: "unit-test",
					params: {},
					reason: "agent trigger",
				});
				expect(out).toEqual({ buildId: BUILD_ID });
			});
		}
	);

	it(
		"refs/tags/… 且显式 commit ⇒ 不反查 head；params/reason 原样进体",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const explicitCommit = "abcdef0123456789abcdef0123456789abcdef01";
				const out = await call({
					trigger: {
						project: "demo/proj",
						ref: "refs/tags/v1.0.0",
						job: "release",
						commit: explicitCommit,
						reason: "manual run",
						params: { env: ["prod"], flags: ["a", "b"] },
					},
				});
				expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
					"GET /~api/projects/ids/demo/proj",
					"POST /~api/job-runs",
				]);
				expect(world.requests.at(-1)?.body).toEqual({
					"@type": "JobRunOnCommit",
					projectId: PROJECT_ID,
					commitHash: explicitCommit,
					refName: "refs/tags/v1.0.0",
					jobName: "release",
					params: { env: ["prod"], flags: ["a", "b"] },
					reason: "manual run",
				});
				expect(out).toEqual({ buildId: BUILD_ID });
			});
		}
	);

	it("refs/tags/… 缺省 commit ⇒ 反查 tags 端点取 head", { timeout: 30_000 }, async () => {
		await withMock(async (world) => {
			await call({
				trigger: { project: "demo/proj", ref: "refs/tags/v1.0.0", job: "release" },
			});
			expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
				"GET /~api/projects/ids/demo/proj",
				`GET /~api/repositories/${PROJECT_ID}/tags/v1.0.0`,
				"POST /~api/job-runs",
			]);
			expect(world.requests.at(-1)?.body).toMatchObject({
				"@type": "JobRunOnCommit",
				commitHash: TAG_HEAD,
				refName: "refs/tags/v1.0.0",
			});
		});
	});
});

describe("onedev_build trigger · OnPullRequest 形态", () => {
	it(
		"pullRequestId ⇒ @type=JobRunOnPullRequest，不查项目/不查 ref，返回 {buildId}",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const out = await call({ trigger: { pullRequestId: 42, job: "ci" } });
				expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /~api/job-runs"]);
				expect(world.requests[0]?.body).toEqual({
					"@type": "JobRunOnPullRequest",
					pullRequestId: 42,
					jobName: "ci",
					params: {},
					reason: "agent trigger",
				});
				expect(out).toEqual({ buildId: BUILD_ID });
			});
		}
	);
});

describe("onedev_build trigger · 非法输入零 HTTP VALIDATION", () => {
	it(
		"params 只收 Record<string,string[]>：裸字符串/非字符串元素/非对象一律零请求 VALIDATION",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const badCases: Array<Record<string, unknown>> = [
					{ env: "prod" },
					{ env: ["ok", 1] },
					{ env: [["nested"]] },
					["not", "a", "record"],
					null,
				];
				for (const params of badCases) {
					const r = await call({
						trigger: { project: "demo/proj", ref: "main", job: "b", params },
					});
					expect(r.status, `params=${JSON.stringify(params)}`).toBe("error");
					expect(r.code, `params=${JSON.stringify(params)}`).toBe("VALIDATION");
				}
				expect(world.requests).toEqual([]);
			});
		}
	);

	it(
		"trigger 与既有形状（buildId/buildLogs/列表）同传 ⇒ 零请求 VALIDATION 并点名冲突键",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const base = { project: "demo/proj", ref: "main", job: "b" };
				const conflicts: Array<[string, Record<string, unknown>]> = [
					["buildId", { trigger: base, buildId: 1 }],
					["buildLogs", { trigger: base, buildLogs: true }],
					["jobs", { trigger: base, jobs: { project: "demo/proj" } }],
					["query", { trigger: base, query: '"Job" is "x"' }],
					["limit", { trigger: base, limit: 5 }],
				];
				for (const [key, params] of conflicts) {
					const r = await call(params);
					expect(r.status, key).toBe("error");
					expect(r.code, key).toBe("VALIDATION");
					expect(String(r.message ?? "")).toContain(key);
				}
				expect(world.requests).toEqual([]);
			});
		}
	);

	it(
		"缺必填字段 / trigger 非对象 / 非 heads|tags ref 缺 commit ⇒ 零请求 VALIDATION",
		{ timeout: 30_000 },
		async () => {
			await withMock(async (world) => {
				const cases: Array<Record<string, unknown>> = [
					{ trigger: { project: "demo/proj", job: "b" } },
					{ trigger: { ref: "main", job: "b" } },
					{ trigger: { project: "demo/proj", ref: "main" } },
					{ trigger: { pullRequestId: 42 } },
					{ trigger: "main" },
					{ trigger: { project: "demo/proj", ref: "refs/pull/1/head", job: "b" } },
				];
				for (const params of cases) {
					const r = await call(params);
					expect(r.status, JSON.stringify(params)).toBe("error");
					expect(r.code, JSON.stringify(params)).toBe("VALIDATION");
				}
				expect(world.requests).toEqual([]);
			});
		}
	);
});

describe("onedev_build 既有形状负控", () => {
	it("空调用仍是列表；buildId 仍是单条", { timeout: 30_000 }, async () => {
		await withMock(async (world) => {
			const list = await call({});
			expect(world.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /~api/builds"]);
			expect(Array.isArray(list.builds)).toBe(true);
			expect(list.returned).toBe(0);

			const one = await call({ buildId: 9 });
			expect(world.requests.map((r) => r.path)).toEqual([
				"/~api/builds",
				"/~api/builds/9",
				"/~api/projects/7",
			]);
			expect(one.id).toBe(9);
			expect(one.projectPath).toBe("demo/proj");
		});
	});
});
