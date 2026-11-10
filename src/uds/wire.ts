/**
 * 单连接的字节面（pi-onedev#172）：帧怎么成形、错误怎么序列化、超限怎么拒。
 *
 * 这里没有任何业务/生命周期语义 —— 它只被 server.ts 的 framing 骨架使用，是"协议服务端
 * 骨架"里最薄的一层。W3 不需要碰这个文件。
 */
import type * as net from "node:net";
import { serializeError } from "../protocol/errors.js";
import { type FrameDecoder, assertFrameSize, encodeFrame } from "../protocol/frame.js";
import type { ProtocolLimits } from "../protocol/limits.js";

/** 一条连接的状态（framing 状态机 + 该连接自己的在途 controller）。 */
export interface ConnectionState {
	socket: net.Socket;
	decoder: FrameDecoder;
	/** 首帧 hello 之后才允许业务 op。 */
	handshaked: boolean;
	/** requestId -> 该请求**自己的** AbortController（取消隔离的物理基础）。 */
	pending: Map<string, AbortController>;
}

export interface Wire {
	send(state: ConnectionState, frame: Record<string, unknown>): void;
	respondError(
		state: ConnectionState,
		id: string | undefined,
		error: unknown,
		close?: boolean
	): void;
	sendResult(state: ConnectionState, id: string, result: unknown): void;
	abortPending(state: ConnectionState, error: unknown): void;
}

export function createWire(limits: ProtocolLimits, redact: (text: string) => string): Wire {
	const send = (state: ConnectionState, frame: Record<string, unknown>): void => {
		if (state.socket.destroyed) return;
		try {
			state.socket.write(encodeFrame(frame, limits.maxBinaryFrameBytes));
		} catch {
			state.socket.destroy();
		}
	};

	const respondError = (
		state: ConnectionState,
		id: string | undefined,
		error: unknown,
		close = false
	): void => {
		const body = serializeError(error, redact);
		if (id === undefined) {
			// 帧层已损坏：无法关联 id，用 id-less fatal 帧回答后再断开。
			send(state, { ok: false, fatal: true, error: body });
			state.socket.destroy();
			return;
		}
		send(state, { id, ok: false, error: body });
		if (close) state.socket.destroy();
	};

	const sendResult = (state: ConnectionState, id: string, result: unknown): void => {
		const frame = { id, ok: true, result };
		try {
			// 出站也走同一个限额判据：普通 body 超 1 MiB 时以结构化错误回答，
			// 而不是发一个注定被客户端拒收的巨型帧。
			assertFrameSize(JSON.stringify(frame), frame, limits);
			send(state, frame);
		} catch (err) {
			respondError(state, id, err);
		}
	};

	const abortPending = (state: ConnectionState, error: unknown): void => {
		for (const [id, controller] of state.pending) {
			state.pending.delete(id);
			controller.abort(error);
		}
	};

	return { send, respondError, sendResult, abortPending };
}
