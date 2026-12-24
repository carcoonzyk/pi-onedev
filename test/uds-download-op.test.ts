/**
 * 判据：UDS `download` op（pi-onedev#192）。
 *
 * 这一面必须证明四件事，缺一条这个通道就是“看起来能用”：
 *  1. **能力握手**：`SessionDescription.capabilities` 宣告 `download.attachment`（客户端据此判断，
 *     不按版本号猜）；`PROTOCOL_MINOR` 同步升位（本仓的实际机制就是它，见 protocol/limits.ts）。
 *  2. **两侧同一份路径白名单**：客户端在发帧前拒绝，daemon 在入站校验里**也**拒绝 —— 只拦一侧
 *     等于把白名单交给调用方自觉。
 *  3. **旧 daemon 明确拒绝**：老 daemon 没有这个 op，客户端必须先按能力拒绝（DAEMON_INCOMPATIBLE），
 *     而不是把 `unknown op` 的 PROTOCOL_VIOLATION 当成业务错误。
 *  4. **载荷白名单**：`download` 只允许 {account, path}，塞 url/headers 一律 PROTOCOL_VIOLATION。
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { encodeFrame } from "../src/protocol/frame.js";
import { PROTOCOL_MINOR } from "../src/protocol/limits.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import { type ProtocolServer, createProtocolServer } from "../src/uds/server.js";
import { hasCode } from "./support/error-codes.js";
import { ACCOUNT, tempSocketPath } from "./support/uds-fixtures.js";

const SITE_PATH = "/~downloads/projects/11/attachments/uuid-1404/report%20(1).png";

interface Harness {
	server: ProtocolServer;
	client: UdsOneDevClient;
	downloads: { account: AccountDescriptor; path: string }[];
	cleanup: () => Promise<void>;
}

async function harness(opts: { capabilities?: readonly string[] } = {}): Promise<Harness> {
	const tmp = tempSocketPath("pi-onedev-dl-op-");
	const downloads: { account: AccountDescriptor; path: string }[] = [];
	const server = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "dl-instance",
		serverVersion: "9.9.9",
		...(opts.capabilities === undefined ? {} : { capabilities: opts.capabilities }),
		handlers: {
			me: async () => ({ id: 1, name: "fixture" }),
			request: async () => ({ body: {} }),
			invalidate: async () => ({}),
			status: async (facts) => facts,
			download: async (account, sitePath) => {
				downloads.push({ account, path: sitePath });
				return {
					path: `${tmp.dir}/x/file.bin`,
					root: `${tmp.dir}/x`,
					bytes: 3,
					contentType: "application/octet-stream",
					sha256: "a".repeat(64),
					fileName: "file.bin",
				};
			},
		},
	});
	const client = new UdsOneDevClient({ socketPath: tmp.socketPath, account: ACCOUNT });
	return {
		server,
		client,
		downloads,
		cleanup: async () => {
			client.close();
			await server.close();
			tmp.cleanup();
		},
	};
}

const live = new Set<Harness>();
async function start(opts: { capabilities?: readonly string[] } = {}): Promise<Harness> {
	const h = await harness(opts);
	live.add(h);
	return h;
}
afterEach(async () => {
	for (const h of live) await h.cleanup();
	live.clear();
});

/** 裸 socket：只测协议面（hello 握手 + 一帧 + 读一帧）。 */
async function rawCall(socketPath: string, frame: Record<string, unknown>) {
	const socket = net.connect(socketPath);
	let buffer = "";
	const lines: string[] = [];
	socket.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			lines.push(buffer.slice(0, nl));
			buffer = buffer.slice(nl + 1);
			nl = buffer.indexOf("\n");
		}
	});
	await new Promise<void>((resolve) => socket.once("connect", resolve));
	const waitForLine = async (): Promise<Record<string, unknown>> => {
		const deadline = Date.now() + 4000;
		while (lines.length === 0) {
			if (Date.now() > deadline) throw new Error("raw call timed out");
			await new Promise((r) => setTimeout(r, 5));
		}
		return JSON.parse(lines.shift() as string) as Record<string, unknown>;
	};
	socket.write(
		encodeFrame({
			protocol: { major: 1, minor: PROTOCOL_MINOR },
			id: "hello-1",
			op: "hello",
			payload: {},
		})
	);
	await waitForLine();
	socket.write(encodeFrame(frame));
	const reply = await waitForLine();
	socket.destroy();
	return reply;
}

describe("#192 UDS download op：能力 / 双侧白名单 / 旧 daemon", () => {
	it("capability 宣告 download.attachment，PROTOCOL_MINOR 升位到 >= 1", async () => {
		expect(PROTOCOL_MINOR).toBeGreaterThanOrEqual(1);
		const h = await start();
		const desc = await h.client.describeSession();
		expect(desc.capabilities).toContain("download.attachment");
		expect(desc.protocolMinor).toBeGreaterThanOrEqual(1);
	});

	it("happy path：路径原样交给 daemon，描述原样回来（字节从不跨境）", async () => {
		const h = await start();
		const out = await h.client.downloadSitePath(SITE_PATH);
		expect(h.downloads).toHaveLength(1);
		expect(h.downloads[0]?.path).toBe(SITE_PATH);
		expect(h.downloads[0]?.account.login).toBe(ACCOUNT.login);
		expect(out.bytes).toBe(3);
		expect(out.sha256).toHaveLength(64);
		expect(out.path.startsWith(out.root)).toBe(true);
	});

	it("客户端白名单：非法路径在发帧前就 VALIDATION（daemon 一个帧都收不到）", async () => {
		const h = await start();
		for (const bad of [
			"/~api/issues/1",
			"/~downloads/projects/11/attachments/../b",
			"/~downloads/projects/11/attachments/a%2Fb/c",
		]) {
			let caught: unknown;
			try {
				await h.client.downloadSitePath(bad);
			} catch (err) {
				caught = err;
			}
			expect(hasCode(caught, "VALIDATION"), bad).toBe(true);
		}
		expect(h.downloads).toHaveLength(0);
	});

	it("daemon 侧白名单：绕过客户端直接发帧同样被拒（PROTOCOL_VIOLATION）", async () => {
		const h = await start();
		const reply = await rawCall(h.server.socketPath, {
			protocol: { major: 1, minor: PROTOCOL_MINOR },
			id: "dl-bad",
			op: "download",
			payload: { account: ACCOUNT, path: "/~downloads/projects/11/attachments/../b" },
		});
		expect(reply.ok).toBe(false);
		const error = (reply as { error: { message: string } }).error;
		expect(error.message).toContain("protocol violation");
		expect(h.downloads).toHaveLength(0);
	});

	it("载荷白名单：download 不接受 url/headers 等旁路字段", async () => {
		const h = await start();
		const reply = await rawCall(h.server.socketPath, {
			protocol: { major: 1, minor: PROTOCOL_MINOR },
			id: "dl-extra",
			op: "download",
			payload: { account: ACCOUNT, path: SITE_PATH, url: "http://evil.example/x" },
		});
		expect(reply.ok).toBe(false);
		expect(h.downloads).toHaveLength(0);
	});

	it("旧 daemon（无此能力）：客户端明确拒绝 DAEMON_INCOMPATIBLE，不发 download 帧", async () => {
		const h = await start({ capabilities: ["cancel", "request.binary.base64"] });
		let caught: unknown;
		try {
			await h.client.downloadSitePath(SITE_PATH);
		} catch (err) {
			caught = err;
		}
		expect(hasCode(caught, "DAEMON_INCOMPATIBLE")).toBe(true);
		expect(h.downloads).toHaveLength(0);
	});
});
