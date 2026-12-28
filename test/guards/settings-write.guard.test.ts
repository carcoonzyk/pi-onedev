/**
 * 守卫：`onedev_settings` 分支保护读-改-写（pi-onedev#267）。
 *
 * 穿透注册面（dist 入口 → 真 UDS 客户端 → 本地 mock HTTP），断言：
 *   - dryRun 默认只读（仅 GET setting，零 POST；回计划 + snapshot）；
 *   - confirm 不匹配 / 环境门控关闭 ⇒ VALIDATION 且零请求；
 *   - apply 序列 = GET → POST → 回读 GET；整包只 splice 目标分支保护的
 *     jobNames / requireStrictBuilds，其余字段原样回传；
 *   - 无匹配 pattern ⇒ 新建 enabled:true 条目，其余保护原样；
 *   - 快照并发冲突 ⇒ CONFLICT 零 POST；回读不一致 ⇒ CONFLICT；
 *   - 403 ⇒ AUTH；400 ⇒ VALIDATION 且透传 validator 属性路径。
 */
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import { collectToolExecutors } from "../support/tool-surface-snapshot.js";

const ENTRY = new URL("../../dist/index.js", import.meta.url).href;
const executors = await collectToolExecutors(ENTRY);
const ENV_ENABLE = "PI_ONEDEV_ALLOW_SETTINGS_WRITE";
const PROJECT = "demo/proj";
const PROJECT_ID = 7;
const SETTING_PATH = `/~api/projects/${PROJECT_ID}/setting`;

type Json = Record<string, unknown>;

const BASE_SETTING: Json = {
	branchProtections: [
		{
			enabled: true,
			branches: "main release/**",
			userMatch: "anyone",
			preventForcedPush: true,
			preventDeletion: true,
			preventCreation: true,
			commitSignatureRequired: false,
			jobNames: ["build"],
			requireStrictBuilds: false,
			reviewRequirement: null,
			disallowedFileTypes: [],
			fileProtections: [],
			customVendorFlag: { keep: "yes" },
		},
		{
			enabled: false,
			branches: "dev",
			userMatch: "anyone",
			jobNames: ["lint"],
			requireStrictBuilds: true,
		},
	],
	tagProtections: [{ name: "v*", preventDeletion: true }],
	issueSetting: { boardSpecs: [{ name: "sprint" }] },
	webHooks: [{ url: "https://example.invalid/hook", secret: "preserve-me" }],
};

interface RecordedRequest {
	method: string;
	path: string;
	body?: unknown;
}

interface MockOptions {
	getStatus?: number;
	postStatus?: number;
	postBody?: string;
	readbackMutator?: (stored: Json) => void;
}

interface MockHandle {
	base: string;
	requests: RecordedRequest[];
	setting: () => Json;
	setSetting: (next: Json) => void;
	resetRequests: () => void;
	stop: () => Promise<void>;
}

function malformedUserMatch(body: unknown): string | null {
	const protections = (body as Json | null)?.branchProtections;
	if (!Array.isArray(protections)) return null;
	for (let i = 0; i < protections.length; i += 1) {
		const entry = protections[i] as Json;
		if (entry.userMatch !== "anyone") {
			return `branchProtections[${i}].userMatch: Malformed user match`;
		}
	}
	return null;
}

const replyJson = (res: http.ServerResponse, code: number, body: unknown) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

function readBody(req: http.IncomingMessage, cb: (text: string) => void): void {
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => cb(Buffer.concat(chunks).toString("utf8")));
}

async function startMock(seed: Json, opts: MockOptions = {}): Promise<MockHandle> {
	let current = structuredClone(seed);
	const requests: RecordedRequest[] = [];

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://mock");
		const path = url.pathname;
		const method = req.method ?? "GET";
		if (!req.headers.authorization) return replyJson(res, 401, { error: "unauthorized" });
		if (path === "/~api/users/me") return replyJson(res, 200, { id: 1, name: "fixture-user" });
		if (path === "/~api/projects" && method === "GET")
			return replyJson(res, 200, [{ id: PROJECT_ID, path: PROJECT, name: "proj" }]);
		if (path === `/~api/projects/${PROJECT_ID}` && method === "GET")
			return replyJson(res, 200, { id: PROJECT_ID, path: PROJECT, name: "proj" });

		if (path === SETTING_PATH && method === "GET") {
			requests.push({ method, path });
			if (opts.getStatus !== undefined)
				return replyJson(res, opts.getStatus, { error: "Not authorized" });
			return replyJson(res, 200, current);
		}
		if (path === SETTING_PATH && method === "POST") {
			readBody(req, (text) => {
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = text;
				}
				requests.push({ method, path, body: parsed });
				const malformed = malformedUserMatch(parsed);
				if (malformed !== null) {
					res.writeHead(500, { "content-type": "text/plain" });
					return res.end(malformed);
				}
				if (opts.postStatus !== undefined) {
					res.writeHead(opts.postStatus, { "content-type": "text/plain" });
					return res.end(opts.postBody ?? "Bad Request");
				}
				current = parsed as Json;
				opts.readbackMutator?.(current);
				res.writeHead(200, { "content-type": "application/json" });
				return res.end("");
			});
			return;
		}
		return replyJson(res, 404, { error: "Not Found" });
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr === null || typeof addr === "string") throw new Error("mock not ready");
	return {
		base: `http://127.0.0.1:${addr.port}`,
		requests,
		setting: () => current,
		setSetting: (next) => {
			current = structuredClone(next);
		},
		resetRequests: () => {
			requests.length = 0;
		},
		stop: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve()))
			);
		},
	};
}

interface Envelope {
	status?: string;
	code?: string;
	message?: string;
	hint?: string;
	[key: string]: unknown;
}

async function invoke(params: Record<string, unknown>): Promise<Envelope> {
	const execute = executors.get("onedev_settings");
	if (execute === undefined) throw new Error("注册面缺少 onedev_settings 工具");
	const res = await execute("settings-test", params);
	const text = res.content[0]?.text ?? "";
	try {
		return JSON.parse(text) as Envelope;
	} catch {
		throw new Error(`onedev_settings 返回非 JSON：${text}`);
	}
}

const savedEnable = process.env[ENV_ENABLE];
afterEach(() => {
	vi.unstubAllEnvs();
	if (savedEnable === undefined) Reflect.deleteProperty(process.env, ENV_ENABLE);
	else process.env[ENV_ENABLE] = savedEnable;
});

async function withMock<T>(
	opts: MockOptions,
	fn: (mock: MockHandle) => Promise<T>,
	seed: Json = BASE_SETTING
): Promise<T> {
	const mock = await startMock(seed, opts);
	installBusinessEnv({ server: mock.base });
	try {
		return await fn(mock);
	} finally {
		await mock.stop();
	}
}

function settingCalls(mock: MockHandle): string[] {
	return mock.requests.filter((r) => r.path === SETTING_PATH).map((r) => r.method);
}

describe("onedev_settings 三层闸门（穿过注册面，零写入）", () => {
	it("dryRun 默认只读：仅 GET setting + 计划 diff + snapshot，零 POST", async () => {
		await withMock({}, async (mock) => {
			Reflect.deleteProperty(process.env, ENV_ENABLE);
			const out = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				requireStrictBuilds: true,
			});
			expect(out.status, JSON.stringify(out)).toBeUndefined();
			expect(out.mode).toBe("dryRun");
			expect(out.projectId).toBe(PROJECT_ID);
			expect(out.branch).toBe("main");
			expect(out.snapshot).toMatch(/^[0-9a-f]{64}$/);
			expect(out.matched).toBe(true);
			expect((out.before as Json).jobNames).toEqual(["build"]);
			expect((out.after as Json).jobNames).toEqual(["build", "test"]);
			expect((out.after as Json).requireStrictBuilds).toBe(true);
			expect((out.after as Json).customVendorFlag).toEqual({ keep: "yes" });
			expect(out.changes).toEqual({
				jobNames: { from: ["build"], to: ["build", "test"] },
				requireStrictBuilds: { from: false, to: true },
			});
			expect(out.writes).toEqual({ performed: 0, planned: 1 });
			expect(settingCalls(mock)).toEqual(["GET"]);
			expect(mock.requests.every((r) => r.method === "GET")).toBe(true);
		});
	});

	it("第二层：confirm 缺失/不匹配 ⇒ VALIDATION，零 HTTP", async () => {
		await withMock({}, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			for (const confirm of [undefined, "demo/proj:dev"]) {
				mock.resetRequests();
				const out = await invoke({
					project: PROJECT,
					branch: "main",
					jobNames: ["build"],
					dryRun: false,
					...(confirm === undefined ? {} : { confirm }),
					snapshot: "a".repeat(64),
				});
				expect(out.status).toBe("error");
				expect(out.code).toBe("VALIDATION");
				expect(out.message).toContain("confirm");
				expect(out.message).toContain("demo/proj:main");
				expect(mock.requests).toEqual([]);
			}
		});
	});

	it("第三层：环境门控默认关闭 ⇒ VALIDATION 点名环境变量，零 HTTP；=1 才放行", async () => {
		await withMock({}, async (mock) => {
			Reflect.deleteProperty(process.env, ENV_ENABLE);
			const blocked = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build"],
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: "a".repeat(64),
			});
			expect(blocked.status).toBe("error");
			expect(blocked.code).toBe("VALIDATION");
			expect(blocked.message).toContain(ENV_ENABLE);
			expect(blocked.message).toContain("关闭");
			expect(mock.requests).toEqual([]);

			process.env[ENV_ENABLE] = "1";
			const allowed = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build"],
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: "a".repeat(64),
			});
			// 快照不匹配应是 CONFLICT（不再被环境门拦截）
			expect(allowed.code).toBe("CONFLICT");
		});
	});
});

describe("onedev_settings apply：GET → POST → 回读，整包只 splice 目标字段", () => {
	it("只改目标分支保护的 jobNames / requireStrictBuilds，其余字段与保护原样回传", async () => {
		await withMock({}, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const dry = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				requireStrictBuilds: true,
			});
			mock.resetRequests();
			const out = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				requireStrictBuilds: true,
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: dry.snapshot,
			});
			expect(out.status, JSON.stringify(out)).toBeUndefined();
			expect(out.mode).toBe("apply");
			expect(out.applied).toBe(true);
			expect(out.writes).toEqual({ performed: 1, planned: 1 });
			expect(settingCalls(mock)).toEqual(["GET", "POST", "GET"]);

			const post = mock.requests.find((r) => r.method === "POST");
			const body = post?.body as Json;
			expect(Object.keys(body).sort()).toEqual(Object.keys(BASE_SETTING).sort());
			expect(body.tagProtections).toEqual(BASE_SETTING.tagProtections);
			expect(body.issueSetting).toEqual(BASE_SETTING.issueSetting);
			expect(body.webHooks).toEqual(BASE_SETTING.webHooks);
			const protections = body.branchProtections as Json[];
			expect(protections).toHaveLength(2);
			expect(protections[1]).toEqual((BASE_SETTING.branchProtections as Json[])[1]);
			const target = protections[0] as Json;
			const original = (BASE_SETTING.branchProtections as Json[])[0] as Json;
			expect(target.jobNames).toEqual(["build", "test"]);
			expect(target.requireStrictBuilds).toBe(true);
			for (const key of Object.keys(original)) {
				if (key === "jobNames" || key === "requireStrictBuilds") continue;
				expect(target[key]).toEqual(original[key]);
			}
			// 服务端状态确实落地
			expect(((mock.setting().branchProtections as Json[])[0] as Json).jobNames).toEqual([
				"build",
				"test",
			]);
			// 回读校验事实进入载荷
			expect((out.readback as Json).verified).toBe(true);
			expect((out.readback as Json).snapshot).toMatch(/^[0-9a-f]{64}$/);
		});
	});

	it("无匹配 pattern ⇒ 新建 enabled:true 条目；其余保护与设置族原样", async () => {
		await withMock({}, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const params = {
				project: PROJECT,
				branch: "release/*",
				jobNames: ["release-build"],
				requireStrictBuilds: true,
			};
			const dry = await invoke(params);
			expect(dry.matched).toBe(false);
			expect(dry.before).toBeNull();
			const after = dry.after as Json;
			expect(after.enabled).toBe(true);
			expect(after.branches).toBe("release/*");
			expect(after.jobNames).toEqual(["release-build"]);
			expect(after.requireStrictBuilds).toBe(true);
			expect(after.userMatch).toBe("anyone");
			mock.resetRequests();
			const out = await invoke({
				...params,
				dryRun: false,
				confirm: "demo/proj:release/*",
				snapshot: dry.snapshot,
			});
			expect(out.status, JSON.stringify(out)).toBeUndefined();
			expect(out.applied).toBe(true);
			const post = mock.requests.find((r) => r.method === "POST");
			const body = post?.body as Json;
			const protections = body.branchProtections as Json[];
			expect(protections).toHaveLength(3);
			expect(protections[0]).toEqual((BASE_SETTING.branchProtections as Json[])[0]);
			expect(protections[1]).toEqual((BASE_SETTING.branchProtections as Json[])[1]);
			expect(protections[2]).toMatchObject({
				enabled: true,
				branches: "release/*",
				jobNames: ["release-build"],
				requireStrictBuilds: true,
			});
			expect((protections[2] as Json).userMatch).toBe("anyone");
			expect(body.tagProtections).toEqual(BASE_SETTING.tagProtections);
		});
	});
});

describe("onedev_settings 并发与回读失败面", () => {
	it("快照并发冲突：dryRun 后 setting 被改，apply 用旧 snapshot ⇒ CONFLICT 零 POST", async () => {
		await withMock({}, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const dry = await invoke({ project: PROJECT, branch: "main", jobNames: ["build", "test"] });
			const stolen = structuredClone(mock.setting());
			const protections = stolen.branchProtections as Json[];
			(protections[0] as Json).jobNames = ["concurrent-writer"];
			mock.setSetting(stolen);
			mock.resetRequests();
			const out = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: dry.snapshot,
			});
			expect(out.status).toBe("error");
			expect(out.code).toBe("CONFLICT");
			expect(out.message).toContain("dryRun");
			expect(settingCalls(mock)).toEqual(["GET"]);
			expect(mock.requests.some((r) => r.method === "POST")).toBe(false);
		});
	});

	it("回读不一致 ⇒ CONFLICT（GET → POST → GET）", async () => {
		const options: MockOptions = {
			readbackMutator: (stored) => {
				const protections = stored.branchProtections as Json[];
				(protections[0] as Json).jobNames = ["server-dropped-job"];
			},
		};
		await withMock(options, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const dry = await invoke({ project: PROJECT, branch: "main", jobNames: ["build", "test"] });
			mock.resetRequests();
			const out = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: dry.snapshot,
			});
			expect(out.status).toBe("error");
			expect(out.code).toBe("CONFLICT");
			expect(out.message).toContain("回读");
			expect(settingCalls(mock)).toEqual(["GET", "POST", "GET"]);
		});
	});

	it("403 GET setting ⇒ AUTH；400 POST setting ⇒ VALIDATION 且透传 validator 属性路径", async () => {
		await withMock({ getStatus: 403 }, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const denied = await invoke({ project: PROJECT, branch: "main", jobNames: ["build"] });
			expect(denied.status).toBe("error");
			expect(denied.code).toBe("AUTH");
			expect(settingCalls(mock)).toEqual(["GET"]);
		});
		const options: MockOptions = {
			postStatus: 400,
			postBody: "branchProtections[0].jobNames: must not be null",
		};
		await withMock(options, async (mock) => {
			process.env[ENV_ENABLE] = "1";
			const dry = await invoke({ project: PROJECT, branch: "main", jobNames: ["build", "test"] });
			mock.resetRequests();
			const invalid = await invoke({
				project: PROJECT,
				branch: "main",
				jobNames: ["build", "test"],
				dryRun: false,
				confirm: "demo/proj:main",
				snapshot: dry.snapshot,
			});
			expect(invalid.status).toBe("error");
			expect(invalid.code).toBe("VALIDATION");
			expect(invalid.message).toContain("branchProtections[0].jobNames");
			expect(settingCalls(mock)).toEqual(["GET", "POST"]);
		});
	});
});
