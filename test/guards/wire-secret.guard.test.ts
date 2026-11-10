/**
 * 守卫：线缆与日志 0 秘密（pi-onedev#172；决议 #167「token 永不作为 UDS 字段」）。
 *
 * 病史形态：秘密泄漏最常见的不是"有人故意打印 token"，而是**透传**——错误消息原样上线路、
 * 账号描述顺手带上 token、日志把整个请求体 dump 出来。所以本守卫不看源码文本，而是：
 *   1. 把假 token 放进**进程环境**（账号描述之外的真实位置，config.ts 的真实来源）；
 *   2. 在客户端与真 daemon 之间插一个**记录字节的 tee socket**，逐字节留存双向流量；
 *   3. 同时劫持 console.* 与 stdout/stderr 写入；
 *   4. 断言：双向字节 0 命中、日志 0 命中、客户端错误消息已脱敏、账号描述无 token 字段。
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OneDevError } from "../../src/runtime/error.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import { createProtocolServer } from "../../src/uds/server.js";
import { ACCOUNT, tempSocketPath } from "../support/uds-fixtures.js";

const FAKE_TOKEN = "pi-onedev-fake-token-0f3a9c1b7d55e2";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** 双向字节记录代理：客户端 -> tee -> daemon，反之亦然。 */
async function startTee(
	upstreamPath: string,
	teePath: string,
	sink: string[]
): Promise<net.Server> {
	const server = net.createServer((client) => {
		const upstream = net.connect(upstreamPath);
		client.on("data", (chunk: Buffer) => {
			sink.push(chunk.toString("latin1"));
			upstream.write(chunk);
		});
		upstream.on("data", (chunk: Buffer) => {
			sink.push(chunk.toString("latin1"));
			client.write(chunk);
		});
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
	});
	await new Promise<void>((r) => server.listen(teePath, r));
	return server;
}

describe("guard: wire / log 0 秘密（pi-onedev#172）", () => {
	it("环境里的假 token 不上线、不进日志，且错误消息已脱敏", async () => {
		const previous = process.env.PI_ONEDEV_TOKEN;
		process.env.PI_ONEDEV_TOKEN = FAKE_TOKEN;

		const tmp = tempSocketPath("pi-onedev-w2-secret-");
		cleanups.push(() => tmp.cleanup());
		const daemonPath = tmp.socketPath;
		const teePath = `${tmp.dir}/tee.sock`;
		const wired: string[] = [];

		// 模拟"daemon 内部某处把上游原文塞进错误消息"的最坏形态：redact 是唯一防线。
		const daemon = await createProtocolServer({
			socketPath: daemonPath,
			instanceId: "secret-instance",
			serverVersion: "0.1.0-test",
			redact: (text) => text.split(FAKE_TOKEN).join("***"),
			handlers: {
				me: async () => ({ id: 1, name: "alice" }),
				request: async (_account, spec) => {
					if (spec.path === "/fail") {
						throw new OneDevError(`upstream rejected credential ${FAKE_TOKEN}`, 401);
					}
					return { body: { ok: true, path: spec.path } };
				},
				invalidate: async () => ({ invalidated: true }),
				status: async (facts) => facts,
			},
		});
		cleanups.push(() => daemon.close());

		const tee = await startTee(daemonPath, teePath, wired);
		cleanups.push(async () => {
			await new Promise<void>((r) => tee.close(() => r()));
		});

		const cli = new UdsOneDevClient({ socketPath: teePath, account: ACCOUNT });
		cleanups.push(() => cli.close());

		// 劫持所有日志出口（守卫结束后原子还原）。
		const logs: string[] = [];
		const originals = {
			log: console.log,
			error: console.error,
			warn: console.warn,
			info: console.info,
			debug: console.debug,
			out: process.stdout.write,
			err: process.stderr.write,
		};
		const capture = (chunk: unknown) => {
			logs.push(typeof chunk === "string" ? chunk : String(chunk));
			return true;
		};
		try {
			console.log = (...args: unknown[]) => capture(args.map(String).join(" "));
			console.error = (...args: unknown[]) => capture(args.map(String).join(" "));
			console.warn = (...args: unknown[]) => capture(args.map(String).join(" "));
			console.info = (...args: unknown[]) => capture(args.map(String).join(" "));
			console.debug = (...args: unknown[]) => capture(args.map(String).join(" "));
			process.stdout.write = capture as unknown as typeof process.stdout.write;
			process.stderr.write = capture as unknown as typeof process.stderr.write;

			expect(await cli.get("/ok")).toEqual({ ok: true, path: "/ok" });
			const err = await cli.get("/fail").catch((e: unknown) => e);
			expect(err).toBeInstanceOf(OneDevError);
			expect((err as OneDevError).status).toBe(401);
			// 脱敏发生在 daemon 侧，客户端只是转发结构化错误。
			expect((err as OneDevError).message).toContain("***");
			expect((err as OneDevError).message).not.toContain(FAKE_TOKEN);
			// 计量快照同样不许出现秘密。
			expect(JSON.stringify(cli.metricsSnapshot())).not.toContain(FAKE_TOKEN);
		} finally {
			console.log = originals.log;
			console.error = originals.error;
			console.warn = originals.warn;
			console.info = originals.info;
			console.debug = originals.debug;
			process.stdout.write = originals.out;
			process.stderr.write = originals.err;
			if (previous === undefined) process.env.PI_ONEDEV_TOKEN = undefined;
			else process.env.PI_ONEDEV_TOKEN = previous;
		}

		const wireBytes = wired.join("");
		expect(wireBytes.length).toBeGreaterThan(0);
		// 线缆 0 命中（请求与响应两个方向都算）。
		expect(wireBytes).not.toContain(FAKE_TOKEN);
		// 日志 0 命中。
		expect(logs.join("\n")).not.toContain(FAKE_TOKEN);
		// 账号描述真的上线了，但只有凭证**类别**，没有凭证值（第 4 条判据不是空跑）。
		expect(wireBytes).toContain('"credential":{"kind":"token"}');
		expect(wireBytes).toContain('"login":"alice"');
	});
});
