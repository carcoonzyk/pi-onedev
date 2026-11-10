/**
 * 协议服务端骨架（pi-onedev#172）。
 *
 * 🔴 W3 边界契约（本文件存在的唯一理由）：
 * 本文件只负责 **framing / 握手 / id 关联 / 取消分发 / 错误序列化 / 限额**。
 * `session.describe` 是纯协议信息（版本 + 会话键 + 能力表），由骨架直接回答；
 * `me` / `request` / `status` / `invalidate` 四类语义**全部委托**注入的 handlers。
 * W3 只需实现 handler + daemon 生命周期（socket 权限、所有权锁、闲置退出、代际隔离），
 * **不得**重写 framing / id 关联 / 取消分发——否则必然分裂成两套协议实现。
 *
 * 取消链（决议 #168）：客户端 cancel{requestId} -> 本骨架里该请求**自己的** AbortController
 * -> handler 把它接到下游 fetch。共享 me 的引用计数属于 handler（W3）：骨架保证"取消 A
 * 只 abort A 的 controller"，因此一个订阅者离开不会误伤其他订阅者。
 *
 * 边界语义：
 *  - 首帧必须是 hello；未知 major 直接 DAEMON_INCOMPATIBLE 并断开（不静默降级）。
 *  - 帧层损坏（非法 JSON / 超限）⇒ 一条 id-less fatal 帧后断开（无法关联 id 时的唯一出口）。
 *  - 校验失败但有 id ⇒ 关联错误帧，连接可继续用（可恢复的协议错误）。
 *  - 客户端断开 ⇒ 该连接所有在途 controller abort（handler 自己决定如何收尾）。
 */
import { unlinkSync } from "node:fs";
import * as net from "node:net";
import { accountSessionKey } from "../protocol/account.js";
import { encodeBase64Binary } from "../protocol/binary.js";
import { cancelledError, disconnectedError, protocolError } from "../protocol/errors.js";
import { FrameDecoder, assertFrameSize, decodeFrameLine } from "../protocol/frame.js";
import {
	PROTOCOL_MAJOR,
	PROTOCOL_MINOR,
	type ProtocolLimits,
	defaultLimits,
} from "../protocol/limits.js";
import type {
	AccountDescriptor,
	RequestResult,
	RequestSpec,
	RuntimeStatus,
	ServerFacts,
	ValidatedCall,
} from "../protocol/messages.js";
import { validateRequestFrame } from "../protocol/validate.js";
import { OneDevError } from "../runtime/error.js";
import { type ConnectionState, createWire } from "./wire.js";

export type { RuntimeStatus } from "../protocol/messages.js";

/** handler 返回的受约束结果：二进制走显式字段，由骨架统一 base64 编码并检查上限。 */
export interface HandlerResult {
	status?: number;
	body?: unknown;
	binary?: Uint8Array;
	contentType?: string;
}

/** 四类语义的注入点（W3 实现它们；本票只提供契约与测试替身）。 */
export interface ProtocolHandlers {
	me(account: AccountDescriptor, signal: AbortSignal): Promise<unknown>;
	request(
		account: AccountDescriptor,
		spec: RequestSpec,
		signal: AbortSignal
	): Promise<HandlerResult>;
	invalidate(account: AccountDescriptor): Promise<unknown>;
	status(facts: ServerFacts): Promise<RuntimeStatus>;
}

export interface ProtocolServerOptions {
	socketPath: string;
	handlers: ProtocolHandlers;
	instanceId: string;
	serverVersion: string;
	limits?: Partial<ProtocolLimits>;
	/** 覆盖协议 major（只用于不兼容性测试；生产恒为 PROTOCOL_MAJOR）。 */
	protocolMajor?: number;
	/** 错误消息脱敏（daemon 必须注入真实 mask；缺省不脱敏，仅测试用）。 */
	redact?: (text: string) => string;
}

export interface ProtocolServer {
	readonly socketPath: string;
	readonly instanceId: string;
	readonly serverVersion: string;
	connectionCount(): number;
	activeRequestCount(): number;
	/** 断开全部客户端连接（W3 的"退出先停止新连接"）；服务端继续监听。 */
	dropConnections(reason?: string): void;
	close(): Promise<void>;
}

/** 能力表（minor 兼容扩展的载体：客户端按能力名判断，不按版本号猜）。 */
const CAPABILITIES: readonly string[] = [
	"cancel",
	"account.descriptor",
	"request.binary.base64",
	"session.describe",
	"session.invalidate",
	"runtime.status",
];

/** 一次 op 的结果（JSON 可序列化；二进制已在 HandlerResult -> RequestResult 里编码）。 */
type OpResult = Record<string, unknown> | RequestResult | RuntimeStatus;

interface ServerContext {
	options: ProtocolServerOptions;
	limits: ProtocolLimits;
	facts(): ServerFacts;
}

function toWireResult(result: HandlerResult, limits: ProtocolLimits): RequestResult {
	const wire: RequestResult = {};
	if (result.status !== undefined) wire.status = result.status;
	if (result.body !== undefined) wire.body = result.body;
	if (result.contentType !== undefined) wire.contentType = result.contentType;
	if (result.binary !== undefined) wire.binaryBase64 = encodeBase64Binary(result.binary, limits);
	return wire;
}

async function runCall(
	ctx: ServerContext,
	call: Exclude<ValidatedCall, { op: "hello" | "cancel" }>,
	signal: AbortSignal
): Promise<OpResult> {
	const handlers = ctx.options.handlers;
	switch (call.op) {
		case "session.describe":
			return {
				sessionKey: accountSessionKey(call.account),
				account: call.account,
				protocolMajor: PROTOCOL_MAJOR,
				protocolMinor: PROTOCOL_MINOR,
				capabilities: [...CAPABILITIES],
			};
		case "me":
			return handlers.me(call.account, signal) as Promise<OpResult>;
		case "session.invalidate":
			return handlers.invalidate(call.account) as Promise<OpResult>;
		case "runtime.status":
			return handlers.status(ctx.facts());
		case "request":
			return toWireResult(await handlers.request(call.account, call.spec, signal), ctx.limits);
	}
}

export async function createProtocolServer(
	options: ProtocolServerOptions
): Promise<ProtocolServer> {
	const limits: ProtocolLimits = { ...defaultLimits(), ...options.limits };
	const protocolMajor = options.protocolMajor ?? PROTOCOL_MAJOR;
	const wire = createWire(limits, options.redact ?? ((text: string) => text));
	const startedAt = Date.now();
	const connections = new Set<ConnectionState>();
	let active = 0;

	const facts = (): ServerFacts => ({
		instanceId: options.instanceId,
		serverVersion: options.serverVersion,
		protocolMajor,
		protocolMinor: PROTOCOL_MINOR,
		uptimeMs: Date.now() - startedAt,
		connections: connections.size,
		activeRequests: active,
	});

	const ctx: ServerContext = { options, limits, facts };

	function dropConnections(reason = "connection dropped"): void {
		for (const state of connections) {
			wire.abortPending(state, disconnectedError(reason));
			state.socket.destroy();
		}
		connections.clear();
	}

	const dispatch = async (
		state: ConnectionState,
		call: Exclude<ValidatedCall, { op: "hello" }>
	): Promise<void> => {
		if (call.op === "cancel") {
			const target = state.pending.get(call.requestId);
			target?.abort(new Error("cancelled by peer"));
			wire.send(state, { id: call.id, ok: true, result: { cancelled: target !== undefined } });
			return;
		}
		// 🔴 在途 id 重复 ⇒ 连接级 PROTOCOL_VIOLATION，**绝不覆盖**原 pending
		// （pi-onedev#172 轮 2 / P2-2）。覆盖的后果是取消隔离被破坏：`cancel{requestId}` 只会
		// 打到后写入的 controller，而先完成者 finally 再 delete 掉同一个 id，后续取消就落空。
		//
		// 为什么是 fatal 而不是"可恢复错误帧"：同 id 在途时，一条 `{id, ok:false}` 的错误帧
		// 本身就会被客户端当成**原请求**的响应（pending 按 id 关联），也就是用它来修
		// "劫持原请求"这件事的手段本身就是劫持。id 冲突在一条连接内不可消歧 ⇒ 按连接级
		// 协议错误处理：id-less fatal 帧 + 断开（客户端所有 pending 以 PROTOCOL_VIOLATION 收尾），
		// 服务端进程状态不受影响（新连接照常可用）。
		if (state.pending.has(call.id)) {
			wire.respondError(
				state,
				undefined,
				protocolError(
					"PROTOCOL_VIOLATION",
					`duplicate in-flight request id ${JSON.stringify(call.id.slice(0, 32))}`
				)
			);
			return;
		}
		const controller = new AbortController();
		state.pending.set(call.id, controller);
		active += 1;
		try {
			const result = await runCall(ctx, call, controller.signal);
			if (controller.signal.aborted) throw cancelledError();
			wire.sendResult(state, call.id, result);
		} catch (err) {
			wire.respondError(state, call.id, controller.signal.aborted ? cancelledError() : err);
		} finally {
			state.pending.delete(call.id);
			active -= 1;
		}
	};

	const handleLine = async (state: ConnectionState, line: string): Promise<void> => {
		let id: string | undefined;
		let call: ValidatedCall;
		try {
			const frame = decodeFrameLine(line);
			assertFrameSize(line, frame, limits);
			if (typeof frame.id === "string") id = frame.id;
			call = validateRequestFrame(frame, limits, protocolMajor);
		} catch (err) {
			const incompatible = err instanceof OneDevError && err.cause?.code === "DAEMON_INCOMPATIBLE";
			wire.respondError(state, id, err, incompatible);
			return;
		}
		if (call.op === "hello") {
			state.handshaked = true;
			wire.sendResult(state, call.id, {
				protocolMajor,
				protocolMinor: PROTOCOL_MINOR,
				instanceId: options.instanceId,
				serverVersion: options.serverVersion,
			});
			return;
		}
		if (!state.handshaked) {
			wire.respondError(
				state,
				call.id,
				protocolError("PROTOCOL_VIOLATION", "handshake required: the first frame must be hello"),
				true
			);
			return;
		}
		void dispatch(state, call);
	};

	const server = net.createServer((socket) => {
		const state: ConnectionState = {
			socket,
			decoder: new FrameDecoder({ maxBytes: limits.maxBinaryFrameBytes }),
			handshaked: false,
			pending: new Map(),
		};
		connections.add(state);
		socket.on("data", (chunk: Buffer) => {
			let lines: string[];
			try {
				lines = state.decoder.push(chunk);
			} catch (err) {
				// 超限/畸形帧：一条 fatal 帧后断开，绝不无限缓冲。
				wire.respondError(state, undefined, err);
				return;
			}
			for (const line of lines) void handleLine(state, line);
		});
		socket.on("close", () => {
			connections.delete(state);
			wire.abortPending(state, disconnectedError("client disconnected"));
		});
		socket.on("error", () => {
			// close 紧随其后，清理逻辑只在 close 里做一次。
		});
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(options.socketPath);
	});

	return {
		socketPath: options.socketPath,
		instanceId: options.instanceId,
		serverVersion: options.serverVersion,
		connectionCount: () => connections.size,
		activeRequestCount: () => active,
		dropConnections,
		async close() {
			dropConnections("daemon shutting down");
			await new Promise<void>((resolve) => server.close(() => resolve()));
			try {
				unlinkSync(options.socketPath);
			} catch {
				// 已被移除（或从未建立）：关闭语义不因此失败。
			}
		},
	};
}
