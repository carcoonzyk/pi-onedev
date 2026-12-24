/**
 * 协议服务端骨架（pi-onedev#172）。
 *
 * 🔴 W3 边界契约：本文件只负责 **framing / 握手 / id 关联 / 取消分发 / 错误序列化 / 限额**；
 * `session.describe` 由骨架直接回答，`me` / `request` / `status` / `invalidate` 四类语义
 * **全部委托**注入的 handlers。W3 只实现 handler + daemon 生命周期（socket 权限、所有权锁、
 * 闲置退出、代际隔离），**不得**重写 framing / id 关联 / 取消分发（否则必然分裂成两套协议）。
 *
 * 取消链（决议 #168）：cancel{requestId} -> 该请求**自己的** AbortController -> handler 接到
 * 下游 fetch。骨架只保证「取消 A 只 abort A 的 controller」；共享 me 的引用计数属于 handler（W3）。
 *
 * 边界语义：首帧必须 hello（未知 major ⇒ DAEMON_INCOMPATIBLE，不降级）；帧层损坏 ⇒ 一条
 * id-less fatal 帧后断开；校验失败但有 id ⇒ 关联错误帧、连接可续用；客户端断开 ⇒ 该连接
 * 所有在途 controller abort。重复在途 id 为何是 fatal，见 `dispatch` 现场注释与 #172 评论。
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
import { SERVER_CAPABILITIES } from "../protocol/messages.js";
import { validateRequestFrame } from "../protocol/validate.js";
import type { SiteDownloadResult } from "../runtime/contract.js";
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
	/**
	 * 站点文件落盘下载（pi-onedev#192）：handler 只回**文件描述**，字节不进帧。
	 * 结果是 JSON（path/root/bytes/contentType/sha256/fileName），由客户端结构校验。
	 */
	download(
		account: AccountDescriptor,
		sitePath: string,
		signal: AbortSignal
	): Promise<SiteDownloadResult>;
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
	/** 覆盖能力表（只用于能力协商测试：模拟一个还没有 download.attachment 的旧 daemon）。 */
	capabilities?: readonly string[];
	/** 错误消息脱敏（daemon 必须注入真实 mask；缺省不脱敏，仅测试用）。 */
	redact?: (text: string) => string;
	/**
	 * 关闭时是否由**骨架**unlink socket 文件（默认 true，保持 W2 行为）。
	 *
	 * 🔴 W3（#173）必须传 false：daemon 退出前要校验 instanceId / inode 才允许删 socket
	 * （防误删继任者）。骨架无条件 unlink 会把那个校验变成摆设——这正是本票要禁止的形态。
	 */
	removeSocketOnClose?: boolean;
}

export interface ProtocolServer {
	readonly socketPath: string;
	readonly instanceId: string;
	readonly serverVersion: string;
	connectionCount(): number;
	activeRequestCount(): number;
	/** 断开全部客户端连接（W3 的"退出先停止新连接"）；服务端继续监听。 */
	dropConnections(reason?: string): void;
	/** 停止接受新连接（立即生效，不等待既有连接结束）；已在监听状态则无操作。 */
	stopAccepting(): void;
	close(): Promise<void>;
}

/** 一次 op 的结果（JSON 可序列化；二进制已在 HandlerResult -> RequestResult 里编码）。 */
type OpResult = Record<string, unknown> | RequestResult | RuntimeStatus;

interface ServerContext {
	options: ProtocolServerOptions;
	limits: ProtocolLimits;
	/** 本实例宣告的能力表（options.capabilities 只是测试覆盖点，生产恒为 SERVER_CAPABILITIES）。 */
	capabilities: readonly string[];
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
				capabilities: [...ctx.capabilities],
			};
		case "me":
			return handlers.me(call.account, signal) as Promise<OpResult>;
		case "session.invalidate":
			return handlers.invalidate(call.account) as Promise<OpResult>;
		case "runtime.status":
			return handlers.status(ctx.facts());
		case "request":
			return toWireResult(await handlers.request(call.account, call.spec, signal), ctx.limits);
		case "download":
			return handlers.download(call.account, call.path, signal) as Promise<OpResult>;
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
	let accepting = true;

	const facts = (): ServerFacts => ({
		instanceId: options.instanceId,
		serverVersion: options.serverVersion,
		protocolMajor,
		protocolMinor: PROTOCOL_MINOR,
		uptimeMs: Date.now() - startedAt,
		connections: connections.size,
		activeRequests: active,
	});

	// 能力表的唯一读取口：hello / session.describe 与 runCall 都读这一份（不各拼一遍）。
	const capabilities = options.capabilities ?? SERVER_CAPABILITIES;
	const ctx: ServerContext = { options, limits, capabilities, facts };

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
		// 🔴 在途 id 重复 ⇒ 连接级 PROTOCOL_VIOLATION，**绝不覆盖**原 pending（#172 轮 2 / P2-2）：
		// 覆盖会破坏取消隔离（cancel 打到后写入的 controller，先完成者再 delete 使后续取消落空）；
		// 而用 `{id, ok:false}` 错误帧「可恢复地」回答也不行——它按 id 会被当成**原请求**的响应，
		// 即修劫持的手段本身就是劫持。完整理由（为何只能 fatal）在 pi-onedev#172 评论。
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

	function stopAccepting(): void {
		if (!accepting) return;
		accepting = false;
		// 不等待回调：close() 的回调要等**所有**连接结束，而排空是调用方（W3）的显式步骤。
		server.close(() => {});
	}

	return {
		socketPath: options.socketPath,
		instanceId: options.instanceId,
		serverVersion: options.serverVersion,
		connectionCount: () => connections.size,
		activeRequestCount: () => active,
		dropConnections,
		stopAccepting,
		async close() {
			dropConnections("daemon shutting down");
			if (accepting) {
				accepting = false;
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
			if (options.removeSocketOnClose === false) return;
			try {
				unlinkSync(options.socketPath);
			} catch {
				// 已被移除（或从未建立）：关闭语义不因此失败。
			}
		},
	};
}
