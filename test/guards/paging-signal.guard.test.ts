/**
 * 守卫：分页读链的**取消落脚点**（pi-onedev#172 轮 3；轮 2 判词 P2-1）。
 *
 * 病史：`getPagedResult` / `getPaged` 从来没有 `signal` 形参，`pagedThrough` 也没有中止点
 * ⇒ 调用方 abort 之后第 2..N 页照发。`#168 §2`「已排队未发请求不得再发」在分页路径上不
 * 成立，而 W5 的 `execute(signal)` 一旦用于 list/ready 就**无处可传**（长读最多多打 2 次
 * 上游、每次可挂 30s）。轮 2 的 D2 写「signal 链缺口 0」，覆盖的是点对点 RPC，不含这条。
 *
 * 本守卫钉三件事（判据一律是**可观察的请求次数 / 连接状态**，不是错误文案）：
 *  1. `pagedThrough` 的**页间**中止点：第 1 页数据到手后 abort ⇒ 上游只被取过 1 次；
 *  2. Direct 客户端：abort 发生在**页内** ⇒ 上游 HTTP 观测到连接提前关闭（真取消到 fetch），
 *     且绝不会再出现第 2 页请求；
 *  3. UDS 客户端：同上，走真 unix socket + 真协议服务端；daemon 侧 handler 必须观测到
 *     abort，且 `request` op 只会出现 1 次。
 * 另加正向负控：不带 signal 时照常翻完 3 页（防「永远抛取消」这种假绿）。
 *
 * 🔴 变异自证：摘掉 `pagedThrough` 的 `ensureNotCancelled` ⇒ 用例 1 红在
 * `offsets === [0]`（实得 [0,100,200]）；把 signal 从 Direct/UDS 的**每页请求**里摘掉
 * （保留页间检查）⇒ 用例 2/3 红在 `closedEarly/aborted`（取消只停在页间，在途页照跑）。
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../../src/client.js";
import type { AccountDescriptor } from "../../src/protocol/messages.js";
import { OneDevError } from "../../src/runtime/error.js";
import { pagedThrough } from "../../src/runtime/paging.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import { type ProtocolHandlers, createProtocolServer } from "../../src/uds/server.js";
import { abortableDelay, causeOf, tempSocketPath, waitFor } from "../support/uds-fixtures.js";

/** 第 1 页被「按住」的时长：取消必须发生在它结束**之前**，否则测的就不是取消。 */
const HOLD_MS = 150;
/** 取消生效后仍给"漏网的第 2 页"留出的时间窗（不靠它判绿，只靠它判红）。 */
const GRACE_MS = HOLD_MS + 150;
const PAGE = 100;
const LIMIT = 300;

interface Hit {
	offset: number;
	/** 上游在写响应头之前就观测到连接关闭（= 真取消捅到了 fetch，不是本地假 reject）。 */
	closedEarly: boolean;
}

const hits: Hit[] = [];
const timers = new Set<ReturnType<typeof setTimeout>>();
const disposers: Array<() => void | Promise<void>> = [];
let server: http.Server;
let base = "";

function offsets(): number[] {
	return hits.map((h) => h.offset).sort((a, b) => a - b);
}

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake");
		const offset = Number(url.searchParams.get("offset") ?? 0);
		const count = Number(url.searchParams.get("count") ?? 0);
		const hit: Hit = { offset, closedEarly: false };
		hits.push(hit);
		res.on("close", () => {
			if (!res.writableEnded) hit.closedEarly = true;
		});
		const timer = setTimeout(
			() => {
				timers.delete(timer);
				if (res.writableEnded || res.destroyed) return;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify(
						Array.from({ length: count }, (_v, i) => ({
							id: offset + i,
							number: offset + i,
							title: `#${offset + i}`,
							state: "Open",
						}))
					)
				);
			},
			// 第 1 页按住等取消；后续页立即返回（取消没生效时第 2、3 页会照发）。
			offset === 0 ? HOLD_MS : 0
		);
		timers.add(timer);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
	for (const t of timers) clearTimeout(t);
	await new Promise<void>((r) => server.close(() => r()));
});

afterEach(async () => {
	for (const fn of disposers.splice(0).reverse()) await fn();
	hits.length = 0;
});

function directClient(accountName: string): DirectOneDevClient {
	// 假凭证：低熵占位符 —— `token: "<高熵值>"` 会命中 gitleaks generic-api-key 的
	// 关键字+熵(≥3.7)判据，真告警会被这类噪声淹没（pi-onedev#172 轮 4 / W-6）。
	const cli = new DirectOneDevClient({ name: accountName, server: base, token: "test-token" });
	disposers.push(() => cli.dispose());
	return cli;
}

function descriptor(accountName: string): AccountDescriptor {
	return {
		configPath: "/mnt/tmp/pi-onedev-w2-evidence/config.json",
		selection: { kind: "explicit", accountName },
		server: base,
		login: accountName,
		credential: { kind: "token" },
	};
}

/** 真协议服务端（真 unix socket）当 daemon 替身：只记 offset 与"handler 是否被 abort"。 */
async function startDaemon(): Promise<{
	socketPath: string;
	offsets: number[];
	records: Array<{ aborted: boolean }>;
}> {
	const tmp = tempSocketPath("pi-onedev-w2-paging-");
	const offsetsSeen: number[] = [];
	const records: Array<{ aborted: boolean }> = [];
	const handlers: ProtocolHandlers = {
		me: async () => ({ id: 1, name: "paging" }),
		request: async (_account, spec, signal) => {
			const offset = Number(spec.query?.offset ?? 0);
			const count = Number(spec.query?.count ?? 0);
			const rec: { aborted: boolean } = { aborted: false };
			signal.addEventListener("abort", () => {
				rec.aborted = true;
			});
			offsetsSeen.push(offset);
			// 拿**引用**记账：abort 之后 abortableDelay 会抛出，末尾的赋值根本不会执行。
			records.push(rec);
			if (offset === 0) await abortableDelay(HOLD_MS, signal);
			return {
				body: Array.from({ length: count }, (_v, i) => ({ id: offset + i, number: offset + i })),
			};
		},
		invalidate: async () => ({ invalidated: true }),
		status: async (facts) => facts,
	};
	const proto = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "paging-instance",
		serverVersion: "0.1.0-test",
		handlers,
	});
	disposers.push(async () => {
		await proto.close();
		tmp.cleanup();
	});
	return { socketPath: tmp.socketPath, offsets: offsetsSeen, records };
}

describe("guard: 分页读链的取消落脚点（pi-onedev#172 / P2-1）", () => {
	it("pagedThrough：第 1 页取回后 abort ⇒ 已排队未发的第 2 页不得再发", async () => {
		const ac = new AbortController();
		const fetched: number[] = [];
		const run = pagedThrough<number>(
			async (offset, count) => {
				fetched.push(offset);
				const rows = Array.from({ length: count }, (_v, i) => offset + i);
				// 第 1 页的数据已经在手；调用方在这一刻取消（页间窗口）。
				ac.abort();
				return rows;
			},
			{ pageSize: PAGE, limit: LIMIT, signal: ac.signal }
		);
		const err = await run.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		expect(fetched).toEqual([0]);
	});

	it("Direct：abort 在页内 ⇒ 上游连接提前关闭，且第 2 页请求绝不发出", async () => {
		const cli = directClient("paging-direct");
		const ac = new AbortController();
		const run = cli.getPaged("/issues", {}, LIMIT, { signal: ac.signal });
		await waitFor(() => hits.length === 1);
		ac.abort();
		const err = await run.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		// 真取消到 HTTP：只 reject 本地 promise 不会让上游观测到"响应头之前就关闭"。
		await waitFor(() => hits[0]?.closedEarly === true);
		await new Promise((r) => setTimeout(r, GRACE_MS));
		expect(offsets()).toEqual([0]);
	});

	it("UDS：abort 在页内 ⇒ daemon handler 观测到 abort，且 request op 只出现 1 次", async () => {
		const daemon = await startDaemon();
		const cli = new UdsOneDevClient({
			socketPath: daemon.socketPath,
			account: descriptor("paging-uds"),
		});
		disposers.push(() => {
			cli.close();
		});
		const ac = new AbortController();
		const run = cli.getPaged("/issues", {}, LIMIT, { signal: ac.signal });
		await waitFor(() => daemon.offsets.length === 1);
		ac.abort();
		const err = await run.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeOf(err)?.code).toBe("CANCELLED");
		await waitFor(() => daemon.records[0]?.aborted === true);
		await new Promise((r) => setTimeout(r, GRACE_MS));
		expect(daemon.offsets).toEqual([0]);
	});

	it("负控：不带 signal 时照常翻完 3 页（取消逻辑不得变成「永远抛」）", async () => {
		const cli = directClient("paging-no-signal");
		const items = (await cli.getPaged("/issues", {}, LIMIT)) as { id: number }[];
		expect(items).toHaveLength(LIMIT);
		expect(items[0]?.id).toBe(0);
		expect(items[LIMIT - 1]?.id).toBe(LIMIT - 1);
		expect(offsets()).toEqual([0, 100, 200]);
	});
});
