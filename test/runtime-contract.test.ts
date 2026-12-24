/**
 * 契约守卫（pi-onedev#171）：统一客户端契约必须是**真的端口**，不是给实现类改个名。
 *
 * ---------------------------------------------------------------------------
 * 为什么「`satisfies` 一下」不算守卫
 * ---------------------------------------------------------------------------
 * `tsconfig.json` 只 include `src/`，测试文件**不被 tsc 检查**——写在测试里的类型断言
 * 是零成本的自我安慰。所以本守卫把契约钉在**运行时事实**上：
 *
 * 1. `DirectOneDevClient.prototype` 的方法集合必须**恰好**等于契约方法集合（+ 两个
 *    文档化的 private helper）：少一个（契约漂移/实现掉队）或多一个（偷偷加公开面）
 *    都判红；
 * 2. 只实现契约成员的**鸭子对象**（`instanceof DirectOneDevClient === false`）必须能被
 *    `listIssuesDetailed` 直接消费——这条才是"端口存在"的证据：业务函数依赖的是契约，
 *    不是实现类。W2 的 `UdsOneDevClient` 走的正是这条路，届时**一行业务代码都不改**；
 * 3. `metricsSnapshot()` 的形状（字段名/零值/可序列化）是契约的一部分（W6 doctor 消费）。
 */
import { describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import { listIssuesDetailed } from "../src/issues/query.js";
import type { ClientMetricsSnapshot, OneDevClientContract } from "../src/runtime/contract.js";
import type { Issue } from "../src/types.js";

// pi-lens-ignore: ast-grep:hardcoded-url
const ACCOUNT = {
	name: "contract-probe",
	server: "http://127.0.0.1:9",
	token: "contract-token-0123456789",
};

/** 契约方法面（与 `OneDevClientContract` 逐项对应）。 */
const CONTRACT_METHODS = [
	"del",
	"downloadSitePath",
	"get",
	"getPaged",
	"getPagedResult",
	"mask",
	"me",
	"metricsSnapshot",
	"post",
	"put",
	"request",
] as const;

/**
 * 契约之外的实现成员：TS private helper（运行时也在原型上）+ 生命周期方法 `dispose()`
 * （释放进程级计量订阅；UDS 客户端不需要它，故**不进契约**）。列出来是为了让"多一个
 * 公开成员"也判红——多出来的东西必须在这里显式登记，不能悄悄长在实现类上。
 */
const IMPL_EXTRA_MEMBERS = ["basicValue", "headers", "dispose"] as const;

function methodNames(): string[] {
	const proto = DirectOneDevClient.prototype as unknown as Record<string, unknown>;
	return Object.getOwnPropertyNames(DirectOneDevClient.prototype)
		.filter((name) => name !== "constructor" && typeof proto[name] === "function")
		.sort();
}

function issue(number: number): Issue {
	return { id: number * 10, number, title: `issue ${number}`, state: "Open" };
}

const ZERO_METRICS: ClientMetricsSnapshot = {
	account: "duck",
	server: "http://duck.invalid",
	requests: { total: 0, byMethod: {} },
	latencyMs: { count: 0, total: 0, max: 0, last: 0 },
	credentialResolutions: 0,
	me: { upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 },
	queue: { waiting: 0, maxWaiting: 0, waitMsTotal: 0 },
	connections: { observed: {}, source: "undici:client:connected" },
};

/**
 * 只实现契约成员的鸭子客户端：**没有** `DirectOneDevClient` 的私有字段/方法，
 * 也**不是**它的实例。业务函数若能消费它，就说明依赖的是契约而不是实现。
 */
function duckClient(rows: Issue[]): OneDevClientContract {
	const seen: string[] = [];
	return {
		server: "http://duck.invalid",
		accountName: "duck",
		mask: (text: string) => text,
		request: async (method: string, path: string) => {
			seen.push(`${method} ${path}`);
			return rows;
		},
		get: async <T>(path: string) => {
			seen.push(`get ${path}`);
			return rows as unknown as T;
		},
		post: async (path: string) => {
			seen.push(`post ${path}`);
			return undefined;
		},
		put: async (path: string) => {
			seen.push(`put ${path}`);
			return undefined;
		},
		del: async (path: string) => {
			seen.push(`del ${path}`);
			return undefined;
		},
		getPagedResult: async <T>() => ({
			items: rows as unknown as T[],
			exhausted: true,
			completeness: { returned: rows.length, truncated: false, nextOffset: null },
		}),
		getPaged: async <T>() => rows as unknown as T[],
		me: async () => ({ id: 1, name: "duck" }),
		// #192：落盘下载同样是契约成员（只回文件描述，字节不进本进程）。
		downloadSitePath: async () => ({
			path: "/mnt/tmp/duck-download/file.bin",
			root: "/mnt/tmp/duck-download",
			bytes: 0,
			contentType: null,
			sha256: "0".repeat(64),
			fileName: "file.bin",
		}),
		metricsSnapshot: () => ({ ...ZERO_METRICS, account: "duck" }),
		// 记录被消费的入口（证明鸭子对象真的被调用过，不是"能编译"而已）。
		__seen: seen,
	} as OneDevClientContract & { __seen: string[] };
}

describe("guard: 统一客户端契约（pi-onedev#171）", () => {
	it("DirectOneDevClient 的原型方法集合 == 契约方法集合（缺一个/多一个都判红）", () => {
		expect(methodNames()).toEqual([...CONTRACT_METHODS, ...IMPL_EXTRA_MEMBERS].sort());
		const cli = new DirectOneDevClient(ACCOUNT);
		expect(cli.server).toBe("http://127.0.0.1:9");
		expect(cli.accountName).toBe("contract-probe");
	});

	it("🔴 鸭子类型契约对象（只实现契约成员）能被业务函数直接消费 —— 端口是真的", async () => {
		const duck = duckClient([issue(1), issue(2)]);
		expect(duck instanceof DirectOneDevClient).toBe(false);

		// 分批路径：getPagedResult（业务模块只认契约成员）
		const paged = await listIssuesDetailed(duck, { project: "demo/proj", limit: 10 });
		expect(paged.issues.map((i) => i.number)).toEqual([1, 2]);
		expect(paged.truncated).toBe(false);
		expect(paged.nextOffset).toBeNull();

		// offset 单页窗口路径：get()
		const window = await listIssuesDetailed(duck, { project: "demo/proj", offset: 0, limit: 5 });
		expect(window.issues).toHaveLength(2);
		expect(window.truncated).toBe(false);

		const seen = (duck as unknown as { __seen: string[] }).__seen;
		expect(seen.length).toBeGreaterThan(0);
	});

	it("metricsSnapshot() 是可序列化的固定形状快照（字段名固定，W6 doctor 直接消费）", () => {
		const cli = new DirectOneDevClient(ACCOUNT);
		const snap = cli.metricsSnapshot();
		expect(Object.keys(snap).sort()).toEqual([
			"account",
			"connections",
			"credentialResolutions",
			"latencyMs",
			"me",
			"queue",
			"requests",
			"server",
		]);
		expect(snap.account).toBe("contract-probe");
		expect(snap.server).toBe("http://127.0.0.1:9");
		expect(snap.connections.source).toBe("undici:client:connected");
		expect(snap.requests).toEqual({ total: 0, byMethod: {} });
		expect(snap.latencyMs).toEqual({ count: 0, total: 0, max: 0, last: 0 });
		expect(snap.credentialResolutions).toBe(0);
		expect(snap.me).toEqual({ upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 });
		expect(snap.queue).toEqual({ waiting: 0, maxWaiting: 0, waitMsTotal: 0 });
		// queue 是**真实数字字段**（W4 接线位），不是占位字符串。
		for (const v of Object.values(snap.queue)) expect(typeof v).toBe("number");
		// 🔴 构造客户端 ≠ 建连：一个请求都没发，真实建连事实必须为空。
		expect(snap.connections.observed).toEqual({});
		expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
	});
});
