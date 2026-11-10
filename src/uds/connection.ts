/**
 * 一条已握手的 UDS 连接（pi-onedev#172）：帧读写、id 关联、取消帧、断连清理。
 *
 * 职责边界（"薄"就薄在这里）：
 *  - **只做传输**：不解释业务、不缓存结果、不重试、不重放；
 *  - **id 关联**：响应顺序任意，凭 id 匹配；未知 id 的响应丢弃并计一次协议违规
 *    （合法取消留下的晚到响应走 voided 集合，不算违规）；
 *  - **断连**：所有 pending 以 DAEMON_DISCONNECTED 结束，绝不自动重放（写请求尤其）；
 *  - **取消**：AbortSignal -> cancel{requestId} 帧 + 本地立即 CANCELLED。
 */
import * as net from "node:net";
import {
	cancelledError,
	disconnectedError,
	errorFromWire,
	protocolError,
} from "../protocol/errors.js";
import { FrameDecoder, assertFrameSize, decodeFrameLine, encodeFrame } from "../protocol/frame.js";
import {
	PROTOCOL_MAJOR,
	PROTOCOL_MINOR,
	type ProtocolLimits,
	defaultLimits,
} from "../protocol/limits.js";
import type {
	HelloAck,
	Op,
	ProtocolVersion,
	RequestFrame,
	ResponseFrame,
} from "../protocol/messages.js";
import { validateResponseFrame } from "../protocol/validate.js";
import { OneDevError } from "../runtime/error.js";

export type ConnectFn = (socketPath: string) => net.Socket;

export interface ConnectionOptions {
	socketPath: string;
	/** 连接入口（默认 net.connect）；W3 的 ensureDaemon 从这里接管。 */
	connect?: ConnectFn;
	limits?: Partial<ProtocolLimits>;
	clientVersion?: string;
	/** 客户端侧协议违规计数回调（未知 id 响应 / 畸形帧 / 超限帧）。 */
	onViolation: (reason: string) => void;
}

interface PendingEntry {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
	detach: () => void;
}

function idPrefix(): string {
	return Math.random().toString(36).slice(2, 8);
}

export class ProtocolConnection {
	private readonly pending = new Map<string, PendingEntry>();
	/** 已作废的 id（取消/超时）：它们的晚到响应必须静默丢弃，不算协议违规。 */
	private readonly voided = new Set<string>();
	private readonly prefix = idPrefix();
	private readonly decoder: FrameDecoder;
	private seq = 0;
	private closed = false;
	private acknowledgedInstance: string | undefined;

	private constructor(
		private readonly socket: net.Socket,
		private readonly limits: ProtocolLimits,
		onViolation: (reason: string) => void
	) {
		this.onViolation = onViolation;
		this.decoder = new FrameDecoder({ maxBytes: limits.maxBinaryFrameBytes });
	}

	private readonly onViolation: (reason: string) => void;

	get alive(): boolean {
		return !this.closed;
	}

	/** 握手后拿到的 daemon instanceId（未握手为 undefined）。 */
	get instanceId(): string | undefined {
		return this.acknowledgedInstance;
	}

	static async open(options: ConnectionOptions): Promise<ProtocolConnection> {
		const limits: ProtocolLimits = { ...defaultLimits(), ...options.limits };
		const connect = options.connect ?? ((socketPath: string) => net.connect(socketPath));
		const socket = connect(options.socketPath);
		const connection = new ProtocolConnection(socket, limits, options.onViolation);
		socket.on("data", (chunk: Buffer) => connection.consume(chunk));
		socket.on("close", () => connection.failAll(disconnectedError()));
		socket.on("error", () => connection.failAll(disconnectedError()));
		await connection.handshake(options.clientVersion);
		return connection;
	}

	/** 发一个 RPC 并等它自己的响应；signal 取消只影响本次调用的 id。 */
	call(
		op: Op,
		payload: Record<string, unknown>,
		options: { signal?: AbortSignal } = {}
	): Promise<unknown> {
		if (this.closed) return Promise.reject(disconnectedError());
		const signal = options.signal;
		if (signal?.aborted) return Promise.reject(cancelledError());
		const id = `${this.prefix}-${++this.seq}`;
		const promise = new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, {
				resolve,
				reject,
				detach: () => {
					signal?.removeEventListener("abort", onAbort);
				},
			});
		});
		const onAbort = () => {
			const entry = this.pending.get(id);
			if (entry === undefined) return;
			this.pending.delete(id);
			entry.detach();
			// 取消帧自己的响应也必须静默丢弃（否则每次取消都被记账成协议违规）。
			this.voided.add(id);
			const cancelId = `${id}-cancel`;
			this.voided.add(cancelId);
			this.send(cancelId, "cancel", { requestId: id });
			entry.reject(cancelledError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		// 🔴 已取消即不发：这里没有"排队"缓冲，帧在检查通过后才写；写之前的 abort 只 reject。
		if (signal?.aborted) {
			onAbort();
			return promise;
		}
		this.send(id, op, payload);
		return promise;
	}

	/** 唯一的入站帧成形点：信封三件套（protocol/id/op）+ payload，缺一不可。 */
	private send(id: string, op: Op, payload: Record<string, unknown>): void {
		const protocol: ProtocolVersion = { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR };
		const frame: RequestFrame = { protocol, id, op, payload };
		this.write(frame);
	}

	/** 主动关闭（客户端进程退出 / 测试收尾）：pending 以 DAEMON_DISCONNECTED 结束。 */
	close(): void {
		this.failAll(disconnectedError("connection closed by client"));
	}

	private async handshake(clientVersion?: string): Promise<void> {
		const ack = (await this.call(
			"hello",
			clientVersion === undefined ? {} : { clientVersion }
		)) as HelloAck;
		if (typeof ack !== "object" || ack === null || typeof ack.protocolMajor !== "number")
			throw protocolError("PROTOCOL_VIOLATION", "daemon hello-ack is malformed");
		if (ack.protocolMajor !== PROTOCOL_MAJOR) {
			const err = protocolError(
				"DAEMON_INCOMPATIBLE",
				`daemon speaks protocol major ${ack.protocolMajor}, client speaks ${PROTOCOL_MAJOR}; refusing to continue (no silent downgrade)`,
				{ hint: "受控重载 daemon（W3）后再试；本客户端不会降级通信" }
			);
			this.failAll(err);
			throw err;
		}
		this.acknowledgedInstance = ack.instanceId;
	}

	private write(frame: RequestFrame): void {
		if (this.closed || this.socket.destroyed) return;
		try {
			this.socket.write(encodeFrame(frame, this.limits.maxBinaryFrameBytes));
		} catch (err) {
			this.failAll(err);
		}
	}

	private consume(chunk: Buffer): void {
		if (this.closed) return;
		let lines: string[];
		try {
			lines = this.decoder.push(chunk);
		} catch (err) {
			this.violation(err);
			return;
		}
		for (const line of lines) this.handleLine(line);
	}

	private handleLine(line: string): void {
		let response: ResponseFrame;
		try {
			const frame = decodeFrameLine(line);
			assertFrameSize(line, frame, this.limits);
			response = validateResponseFrame(frame);
		} catch (err) {
			this.violation(err);
			return;
		}
		if (!response.ok && "fatal" in response) {
			this.failAll(errorFromWire(response.error));
			return;
		}
		const entry = this.pending.get(response.id);
		if (entry === undefined) {
			if (this.voided.has(response.id)) return;
			this.onViolation(`unknown response id ${JSON.stringify(response.id.slice(0, 32))}`);
			return;
		}
		this.pending.delete(response.id);
		entry.detach();
		if (response.ok) entry.resolve(response.result);
		else entry.reject(errorFromWire(response.error));
	}

	private violation(err: unknown): void {
		const error =
			err instanceof OneDevError
				? err
				: protocolError("PROTOCOL_VIOLATION", "daemon sent a malformed frame");
		this.onViolation(error.message);
		this.failAll(error);
	}

	private failAll(error: unknown): void {
		if (this.closed) return;
		this.closed = true;
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			entry.detach();
			entry.reject(error);
		}
		this.socket.destroy();
	}
}
