/**
 * 守卫：UDS 协议边界（pi-onedev#172）。
 *
 * 判据全部打在**真实 socket 的字节**上，不读源码文本：
 *  1. 服务端：握手顺序、未知 major、白名单拒绝（完整 URL / 协议相对 URL / .. / Authorization
 *     头 / 未知 op / 未知字段），且拒绝后可恢复（同一连接继续可用）；
 *  2. 服务端：超长入站帧 ⇒ 结构化 fatal 帧（PROTOCOL_VIOLATION）后断开；
 *  3. 客户端：未知 id 响应必须**丢弃并计入协议违规**，不得错配给别的等待者；
 *  4. 客户端：超长入站帧 ⇒ 结构化 PROTOCOL_VIOLATION；
 *  5. 单源判据：路径安全护栏只有 runtime/http-wire.ts 一份（uds/protocol 只能 import）。
 *
 * 🔴 变异自证（本条守卫的"负载性"证明）：第 7 个用例把解码器的硬上限注入成 Infinity
 * （= 把限额机制删掉），13 MiB 单行立刻被接受。也就是说上面的超限断言**红在限额机制本身**，
 * 不是红在"任何输入都会失败"。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, encodeFrame } from "../../src/protocol/frame.js";
import { MAX_BINARY_FRAME_BYTES, MAX_TEXT_FRAME_BYTES } from "../../src/protocol/limits.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import { createProtocolServer } from "../../src/uds/server.js";
import {
	ACCOUNT,
	abortableDelay,
	causeOf,
	tempSocketPath,
	waitFor,
} from "../support/uds-fixtures.js";

type Frame = Record<string, unknown>;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** 原始客户端：手写字节，绕过薄客户端的任何便利封装。 */
class RawClient {
	private readonly frames: Frame[] = [];
	private closed = false;
	private readonly decoder = new FrameDecoder();

	private constructor(private readonly socket: net.Socket) {
		socket.on("data", (chunk: Buffer) => {
			for (const line of this.decoder.push(chunk)) this.frames.push(JSON.parse(line) as Frame);
		});
		socket.on("close", () => {
			this.closed = true;
		});
		socket.on("error", () => {
			this.closed = true;
		});
	}

	static async connect(socketPath: string): Promise<RawClient> {
		const socket = net.connect(socketPath);
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		const client = new RawClient(socket);
		cleanups.push(() => client.close());
		return client;
	}

	send(frame: Frame): void {
		this.socket.write(encodeFrame(frame));
	}

	sendRaw(text: string): void {
		this.socket.write(text);
	}

	async next(from = 0, timeoutMs = 3000): Promise<Frame> {
		await waitFor(() => this.frames.length > from || this.closed, timeoutMs);
		const frame = this.frames[from];
		if (frame === undefined) throw new Error("对端在回帧前就关闭了连接");
		return frame;
	}

	async waitClosed(timeoutMs = 3000): Promise<void> {
		await waitFor(() => this.closed, timeoutMs);
	}

	close(): void {
		this.socket.destroy();
	}
}

function helloFrame(id = "h1", major = 1): Frame {
	return { protocol: { major, minor: 0 }, id, op: "hello", payload: { clientVersion: "guard" } };
}

function requestFrame(id: string, payload: Frame): Frame {
	return {
		protocol: { major: 1, minor: 0 },
		id,
		op: "request",
		payload: { account: ACCOUNT, method: "GET", ...payload },
	};
}

interface Harness {
	socketPath: string;
	server: Awaited<ReturnType<typeof createProtocolServer>>;
}

async function startServer(prefix: string): Promise<Harness> {
	const tmp = tempSocketPath(prefix);
	cleanups.push(() => tmp.cleanup());
	const server = await createProtocolServer({
		socketPath: tmp.socketPath,
		instanceId: "guard-instance",
		serverVersion: "0.1.0-test",
		handlers: {
			me: async () => ({ id: 1, name: "guard-user" }),
			request: async (_account, spec) => ({ body: { path: spec.path, method: spec.method } }),
			invalidate: async () => ({ invalidated: true }),
			status: async (facts) => facts,
		},
	});
	cleanups.push(() => server.close());
	return { socketPath: tmp.socketPath, server };
}

describe("guard: 协议服务端入站白名单（pi-onedev#172）", () => {
	it("首帧不是 hello ⇒ PROTOCOL_VIOLATION 并断开（握手顺序不可绕过）", async () => {
		const h = await startServer("pi-onedev-w2-g-order-");
		const raw = await RawClient.connect(h.socketPath);
		raw.send(requestFrame("r1", { path: "/issues" }));
		const res = await raw.next();
		expect(res.ok).toBe(false);
		expect((res.error as { code: string }).code).toBe("PROTOCOL_VIOLATION");
		await raw.waitClosed();
	});

	it("已知 major 之外 ⇒ DAEMON_INCOMPATIBLE（不静默降级）", async () => {
		const h = await startServer("pi-onedev-w2-g-major-");
		const raw = await RawClient.connect(h.socketPath);
		raw.send(helloFrame("h1", 2));
		const res = await raw.next();
		expect((res.error as { code: string }).code).toBe("DAEMON_INCOMPATIBLE");
		await raw.waitClosed();
	});

	it("白名单：越界路径 / 完整 URL / Authorization 头 / 未知 op 逐行拒绝，连接仍可恢复", async () => {
		const h = await startServer("pi-onedev-w2-g-table-");
		const raw = await RawClient.connect(h.socketPath);
		raw.send(helloFrame());
		expect((await raw.next(0)).ok).toBe(true);

		const rows: Array<{ name: string; frame: Frame }> = [
			{ name: "越界路径", frame: requestFrame("r1", { path: "/issues/../../administration" }) },
			{ name: "完整 URL", frame: requestFrame("r2", { path: "https://evil.test/~api/issues" }) },
			{ name: "协议相对 URL", frame: requestFrame("r3", { path: "//evil.test/issues" }) },
			{
				name: "Authorization 头",
				frame: requestFrame("r4", { path: "/issues", headers: { authorization: "Basic Zm9v" } }),
			},
			{
				name: "未知 op",
				frame: { protocol: { major: 1, minor: 0 }, id: "r5", op: "shell", payload: {} },
			},
		];
		for (const [i, row] of rows.entries()) {
			raw.send(row.frame);
			const res = await raw.next(1 + i);
			expect(res.id, row.name).toBe(row.frame.id);
			expect((res.error as { code: string }).code, row.name).toBe("PROTOCOL_VIOLATION");
			expect(JSON.stringify(res), row.name).not.toContain("Zm9v");
		}

		// 拒绝是"可恢复的协议错误"，不是把连接打瘸：下一个合法请求照常成功。
		raw.send(requestFrame("ok1", { path: "/issues" }));
		const ok = await raw.next(1 + rows.length);
		expect(ok.ok).toBe(true);
		// wire 上的 result 是 HandlerResult 的编码形态（body 是业务载荷）。
		expect(ok.result).toEqual({ body: { path: "/issues", method: "GET" } });
	});

	it("超长入站帧（13 MiB 无换行）⇒ 结构化 fatal 帧后断开，不无界缓冲", async () => {
		const h = await startServer("pi-onedev-w2-g-big-");
		const raw = await RawClient.connect(h.socketPath);
		raw.send(helloFrame());
		expect((await raw.next(0)).ok).toBe(true);
		raw.sendRaw("x".repeat(MAX_BINARY_FRAME_BYTES + 1024 * 1024));
		const fatal = await raw.next(1);
		expect(fatal.fatal).toBe(true);
		expect((fatal.error as { code: string }).code).toBe("PROTOCOL_VIOLATION");
		await raw.waitClosed();
	});
});

describe("guard: 在途重复 id 不可 overwrite（pi-onedev#172 轮 2 / P2-2）", () => {
	it("同一 id 的在途重复帧 ⇒ PROTOCOL_VIOLATION，handler 只跑一次，拒绝后服务端自身状态不被污染", async () => {
		const tmp = tempSocketPath("pi-onedev-w2-g-dup-");
		cleanups.push(() => tmp.cleanup());
		let calls = 0;
		let aborts = 0;
		const server = await createProtocolServer({
			socketPath: tmp.socketPath,
			instanceId: "dup-instance",
			serverVersion: "0.1.0-test",
			handlers: {
				me: async () => ({ id: 1, name: "dup-user" }),
				request: async (_account, spec, signal) => {
					calls += 1;
					signal.addEventListener("abort", () => {
						aborts += 1;
					});
					await abortableDelay(300, signal);
					return { body: { path: spec.path } };
				},
				invalidate: async () => ({ invalidated: true }),
				status: async (facts) => facts,
			},
		});
		cleanups.push(() => server.close());

		const raw = await RawClient.connect(tmp.socketPath);
		raw.send(helloFrame());
		expect((await raw.next(0)).ok).toBe(true);
		raw.send(requestFrame("dup-1", { path: "/issues" }));
		// 同一 id 的第二帧：若被 dispatch，pending.set 会**顶掉**原请求的 controller，
		// 之后的 cancel 就打到错的对象上（= 取消隔离被破坏）。
		raw.send(requestFrame("dup-1", { path: "/issues" }));
		const res = await raw.next(1);
		expect(res.ok).toBe(false);
		expect(res.fatal).toBe(true);
		expect((res.error as { code: string }).code).toBe("PROTOCOL_VIOLATION");
		await raw.waitClosed();
		// 🔴 判据：handler 只被调用一次 ⇒ 重复帧在校验层就被拒，从未进入 dispatch。
		expect(calls).toBe(1);
		// 原请求随连接收尾被 abort 恰好一次（不是被替换后仍在后台跑）。
		await waitFor(() => aborts === 1);

		// 拒绝是连接级的（同 id 无法消歧），但服务端自身状态没被污染：新连接照常可用。
		const again = await RawClient.connect(tmp.socketPath);
		again.send(helloFrame("h2"));
		expect((await again.next(0)).ok).toBe(true);
		again.send(requestFrame("fresh-1", { path: "/issues" }));
		const ok = await again.next(1);
		expect(ok.ok).toBe(true);
		expect(ok.result).toEqual({ body: { path: "/issues" } });
	});
});

describe("guard: 薄客户端的协议违规处理（pi-onedev#172）", () => {
	/** 极简对端：只做握手，然后按脚本回帧（用来注入客户端无法自造的病态响应）。 */
	async function startPeer(
		prefix: string,
		onRequest: (send: (frame: Frame) => void, frame: Frame) => void
	): Promise<{ socketPath: string; cleanup: () => Promise<void> }> {
		const tmp = tempSocketPath(prefix);
		const server = net.createServer((socket) => {
			const decoder = new FrameDecoder();
			const send = (frame: Frame) => socket.write(encodeFrame(frame));
			socket.on("error", () => undefined);
			socket.on("data", (chunk: Buffer) => {
				for (const line of decoder.push(chunk)) {
					const frame = JSON.parse(line) as Frame;
					if (frame.op === "hello") {
						send({
							id: frame.id,
							ok: true,
							result: {
								protocolMajor: 1,
								protocolMinor: 0,
								instanceId: "peer",
								serverVersion: "peer-0",
							},
						});
						continue;
					}
					onRequest(send, frame);
				}
			});
		});
		await new Promise<void>((r) => server.listen(tmp.socketPath, r));
		cleanups.push(async () => {
			await new Promise<void>((r) => server.close(() => r()));
			tmp.cleanup();
		});
		return { socketPath: tmp.socketPath, cleanup: async () => undefined };
	}

	it("未知 id 响应被丢弃并计入协议违规，真正的等待者仍拿到自己的结果", async () => {
		const peer = await startPeer("pi-onedev-w2-g-ghost-", (send, frame) => {
			send({ id: "ghost-id", ok: true, result: { body: "stolen" } });
			send({ id: frame.id, ok: true, result: { body: { path: "mine" } } });
		});
		const cli = new UdsOneDevClient({ socketPath: peer.socketPath, account: ACCOUNT });
		cleanups.push(() => cli.close());
		const result = await cli.get<{ path: string }>("/issues");
		expect(result).toEqual({ path: "mine" });
		expect(cli.protocolViolations).toBe(1);
	});

	it("超长入站帧（> 1 MiB 文本）⇒ 客户端结构化 PROTOCOL_VIOLATION，不错配结果", async () => {
		const peer = await startPeer("pi-onedev-w2-g-bigin-", (send, frame) => {
			send({ id: frame.id, ok: true, result: { body: "y".repeat(MAX_TEXT_FRAME_BYTES + 64) } });
		});
		const cli = new UdsOneDevClient({ socketPath: peer.socketPath, account: ACCOUNT });
		cleanups.push(() => cli.close());
		const err = await cli.get("/issues").catch((e: unknown) => e);
		expect(causeOf(err)?.code).toBe("PROTOCOL_VIOLATION");
	});

	it("🔴 变异自证：把解码器硬上限注入 Infinity（= 删掉限额机制）后 13 MiB 单行被接受", () => {
		const line = "z".repeat(MAX_BINARY_FRAME_BYTES + 1024);
		// 生产默认：立刻拒绝（上面超限用例依赖的正是这条机制）。
		expect(() => new FrameDecoder().push(Buffer.from(line))).toThrow();
		// 定点变异：同一输入、只把 maxBytes 改成 Infinity ⇒ 不再拒绝（证明红在限额机制本身）。
		expect(() =>
			new FrameDecoder({ maxBytes: Number.POSITIVE_INFINITY }).push(Buffer.from(line))
		).not.toThrow();
	});
});

describe("guard: 判据单源（不写第二份路径正则）", () => {
	function srcFiles(dir: string): string[] {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) return srcFiles(full);
			return entry.name.endsWith(".ts") ? [full] : [];
		});
	}

	it("SAFE_PATH_RE / assertSafeApiPath 只定义在 runtime/http-wire.ts", () => {
		const root = path.resolve(import.meta.dirname, "../../src");
		const definitions = srcFiles(root).filter((file) =>
			/ex(port)? (const|function) (SAFE_PATH_RE|assertSafeApiPath)/.test(readFileSync(file, "utf8"))
		);
		expect(definitions.map((f) => path.relative(root, f))).toEqual(["runtime/http-wire.ts"]);
		// 消费方必须 import 同一入口（不是自己复制字符集）。
		for (const rel of ["protocol/validate.ts", "uds/client.ts"]) {
			expect(readFileSync(path.join(root, rel), "utf8"), rel).toMatch(/assertSafeApiPath/);
		}
	});
});
