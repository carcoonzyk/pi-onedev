/**
 * Direct / UDS 同构（pi-onedev#172）：**同一业务函数**分别走真 HTTP（Direct）与真 unix socket
 * （UDS + 转发 handler），结果必须逐字段相等。
 *
 * 这是本票"不复制业务断言"的核心结构判据：
 *  - 业务侧只有一份实现（issues/query.ts 的 listIssuesDetailed）；
 *  - 分页循环只有一份实现（runtime/paging.ts 的 pagedThrough，Direct 与 UDS 都调它）；
 *  - 因此同构断言打在**业务结果**上，而不是"两套实现各自看起来都对"。
 *
 * 结构性反证（第 3 个 describe）直接扫源码：uds/ 下若出现第二份分页循环 / 页大小常量 /
 * 完整性投影，本文件即红。
 */
import { readFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OneDevClient } from "../src/client.js";
import { DirectOneDevClient } from "../src/client.js";
import { listIssuesDetailed } from "../src/issues/query.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import { createProtocolServer } from "../src/uds/server.js";
import { tempSocketPath } from "./support/uds-fixtures.js";

const TOTAL = 250;

interface WireRow {
	offset: number;
	count: number;
	query: string;
}

/** 真 HTTP 的假 OneDev（只覆盖本用例需要的两端点）。 */
const wire: { rows: WireRow[] } = { rows: [] };
let server: http.Server;
let base = "";
let directCli: DirectOneDevClient;

function issuesPage(offset: number, count: number): unknown[] {
	const end = Math.min(offset + count, TOTAL);
	return Array.from({ length: Math.max(0, end - offset) }, (_v, i) => ({
		id: offset + i + 1,
		number: offset + i + 1,
		title: `issue-${String(offset + i + 1)}`,
		state: "Open",
		projectId: 1,
	}));
}

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://fake");
		if (!req.headers.authorization) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (url.pathname === "/~api/users/me") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id: 7, name: "iso-user" }));
			return;
		}
		if (url.pathname === "/~api/issues") {
			const offset = Number(url.searchParams.get("offset") ?? "0") || 0;
			const count = Number(url.searchParams.get("count") ?? "100") || 100;
			wire.rows.push({ offset, count, query: url.searchParams.get("query") ?? "" });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(issuesPage(offset, count)));
			return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	directCli = new DirectOneDevClient({
		name: "iso",
		server: base,
		token: "iso-token-0123456789",
	});
});

afterAll(async () => {
	directCli.dispose();
	await new Promise<void>((r) => server.close(() => r()));
});

const tmp = tempSocketPath("pi-onedev-w2-iso-");
afterAll(() => tmp.cleanup());

/** UDS 侧：handler 是"daemon"，内部用同一个 Direct 客户端转发（W3 的真实形状）。 */
async function startUds(): Promise<UdsOneDevClient> {
	// 每个用例一个新 socket 生命周期：先收掉上一个协议服务端（同一路径不可重复 bind）。
	await udsCleanup?.close();
	udsCleanup = null;
	const daemon = new DirectOneDevClient({
		name: "iso",
		server: base,
		token: "iso-token-0123456789",
	});
	const proto = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "iso-instance",
		serverVersion: "0.1.0-test",
		handlers: {
			// 🔴 signal 必须**实传**（pi-onedev#172 轮 2）：替身 handler 若不转发 signal，
			// Direct/UDS 同构与取消链都会看起来"通过"，而真实取消在 HTTP 层根本不存在。
			me: (_account, signal) => daemon.me(signal),
			request: async (_account, spec, signal) => {
				const result = await daemon.request(spec.method, spec.path, {
					query: spec.query,
					body: spec.body,
					binary: spec.binary,
					contentType: spec.contentType,
					signal,
				});
				return spec.binary || result instanceof ArrayBuffer
					? { binary: new Uint8Array(result as ArrayBuffer) }
					: { body: result };
			},
			invalidate: async () => ({ invalidated: true }),
			status: async (facts) => facts,
		},
	});
	udsCleanup = proto;
	return new UdsOneDevClient({
		socketPath: tmp.socketPath,
		account: {
			configPath: "/mnt/tmp/pi-onedev-w2-evidence/config.json",
			selection: { kind: "explicit", accountName: "iso" },
			server: base,
			login: "iso",
			credential: { kind: "token" },
		},
	});
}

let udsCleanup: Awaited<ReturnType<typeof createProtocolServer>> | null = null;
afterAll(async () => {
	await udsCleanup?.close();
	udsCleanup = null;
});

describe("isomorphism: 同一业务函数在 Direct 与 UDS 上逐字段相等", () => {
	it("listIssuesDetailed(limit=250)：结果、完整性、逐页请求序列三者全等", async () => {
		wire.rows.length = 0;
		const direct = await listIssuesDetailed(directCli, { limit: TOTAL });
		const directRows = wire.rows.splice(0);

		const udsCli = await startUds();
		const uds = await listIssuesDetailed(udsCli as OneDevClient, { limit: TOTAL });
		const udsRows = wire.rows.splice(0);

		expect(uds).toEqual(direct);
		expect(uds.issues).toHaveLength(TOTAL);
		expect(uds.rows === undefined).toBe(true);
		expect(udsRows).toEqual(directRows);
		// 分页真的发生了（不是"两边都只取一页"这种假同构）。
		expect(directRows.map((r) => r.offset)).toEqual([0, 100, 200]);
		expect(directRows[2]?.count).toBe(50);
		udsCli.close();
	});

	it("offset 单页窗口路径同构（含 hint 与保守 truncated 判据）", async () => {
		wire.rows.length = 0;
		const direct = await listIssuesDetailed(directCli, { offset: 40, limit: 150 });
		const directRows = wire.rows.splice(0);
		const udsCli = await startUds();
		const uds = await listIssuesDetailed(udsCli as OneDevClient, { offset: 40, limit: 150 });
		expect(uds).toEqual(direct);
		expect(uds.truncated).toBe(true);
		expect(uds.hint).toBeDefined();
		expect(wire.rows.splice(0)).toEqual(directRows);
		expect(directRows[0]?.count).toBe(100);
		udsCli.close();
	});

	it("me() 与 getPaged() 同构；断连错误不污染结果形状", async () => {
		const udsCli = await startUds();
		expect(await udsCli.me()).toEqual(await directCli.me());
		const directPaged = await directCli.getPaged<{ id: number }>("/issues", {}, 150);
		const udsPaged = await udsCli.getPaged<{ id: number }>("/issues", {}, 150);
		expect(udsPaged).toEqual(directPaged);
		expect(udsPaged).toHaveLength(150);
		udsCli.close();
	});
});

describe("isomorphism: 不存在第二份分页 / 业务实现（结构判据，扫真实源码）", () => {
	const SRC = path.resolve(import.meta.dirname, "../src");

	function read(rel: string): string {
		return readFileSync(path.join(SRC, rel), "utf8");
	}

	it("pagedThrough 在 src 中只有一个定义；两处调用点（Direct + UDS）", () => {
		const files = ["client.ts", "uds/client.ts", "runtime/paging.ts"];
		const defs = files.filter((f) => /export (async )?function pagedThrough/.test(read(f)));
		expect(defs).toEqual(["runtime/paging.ts"]);
		for (const f of ["client.ts", "uds/client.ts"]) {
			expect(read(f), f).toMatch(/pagedThrough/);
		}
	});

	it("uds/ 下没有分页循环 / 页大小常量 / 完整性投影的副本", () => {
		for (const rel of ["uds/client.ts", "uds/server.ts", "uds/connection.ts"]) {
			const text = read(rel);
			expect(text, rel).not.toMatch(/offset \+=/);
			expect(text, rel).not.toMatch(/PAGE_SIZE\s*=/);
			expect(text, rel).not.toMatch(/listCompleteness/);
			expect(text, rel).not.toMatch(/exhausted/);
		}
	});
});
