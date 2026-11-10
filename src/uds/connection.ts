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

/**
 * 「已作废 id」保留窗口的上限（pi-onedev#172 轮 2 / P2-3）。
 *
 * 作废 id 是**一次性**的：原 id 的晚到响应、cancelId 的 ack 各只会来一次，所以正常情况下
 * 收到就释放。但对端可能永不回原 id（长命连接的常态），于是必须有硬上界——每账号连接是
 * 进程级的，取消次数单调累加，无上界就是设计性泄漏。超出即 FIFO 淘汰最老的。
 */
export const VOIDED_ID_LIMIT = 256;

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
	/** 已被 FIFO 淘汰的最老 id 的序号水位（判定见 `handleLine` 的晚到帧分支）。 */
	private evictedThrough = 0;
	/** 淘汰窗口外晚到的合法帧数（不混进 `onViolation`）。 */
	private lateAfterEviction = 0;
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

	/** 当前保留的已作废 id 数量（长命连接的内存上界；W6 doctor 观测位）。 */
	get voidedCount(): number {
		return this.voided.size;
	}

	/** 淘汰窗口外晚到的合法帧计数（与 `protocolViolations` 分账；W6 doctor 观测位）。 */
	get evictedLateCount(): number {
		return this.lateAfterEviction;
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
			this.rememberVoided(id);
			const cancelId = `${id}-cancel`;
			this.rememberVoided(cancelId);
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
			// 🔴 响应即删（pi-onedev#172 轮 2 / P2-3）：作废 id 是**一次性**的（原 id 的晚到
			// 响应、cancelId 的 ack 各只会来一次），收到就释放。轮 1 只 `has` 不删，于是每次
			// 取消给长命连接留下两条永不回收的短串；这里顺带让"第二个同 id 晚到帧"重新变成
			// 可观测的协议违规（保留窗口是有语义的，不是黑名单）。
			if (this.voided.delete(response.id)) return;
			// 🔴 淘汰水位（pi-onedev#172 轮 3 / P2-2）：FIFO 淘汰掉的最老 id 仍可能**合法**晚到。
			// 把它算成协议违规会让取消风暴下的 `protocolViolations` 虚高——W6 doctor 会因此
			// 读到本来就存在的"协议违规"。故按 id 的单调序号判定"落在已淘汰窗口"，进独立计数：
			// `protocolViolations` 恒只表示"真的不认识这个 id"。
			const seq = this.seqOf(response.id);
			if (seq !== undefined && seq <= this.evictedThrough) {
				this.lateAfterEviction += 1;
				return;
			}
			this.onViolation(`unknown response id ${JSON.stringify(response.id.slice(0, 32))}`);
			return;
		}
		this.pending.delete(response.id);
		entry.detach();
		if (response.ok) entry.resolve(response.result);
		else entry.reject(errorFromWire(response.error));
	}

	/** 登记一个作废 id，并淘汰超出 `VOIDED_ID_LIMIT` 的最老项（对端可能永不回原 id）。 */
	private rememberVoided(id: string): void {
		this.voided.add(id);
		while (this.voided.size > VOIDED_ID_LIMIT) {
			const oldest = this.voided.values().next();
			if (oldest.done === true) break;
			this.voided.delete(oldest.value);
			// 淘汰即抬水位：水位以下的 id 后续晚到时指的是"保留窗口太小"，不是"陌生 id"。
			const seq = this.seqOf(oldest.value);
			if (seq !== undefined && seq > this.evictedThrough) this.evictedThrough = seq;
		}
	}

	/**
	 * 本连接 id 的单调序号（`<prefix>-<n>` 与 `<prefix>-<n>-cancel` 同属一个序列）。
	 * 非本连接的 id ⇒ `undefined`（那是真正的"陌生 id"，必须计违规）。
	 */
	private seqOf(id: string): number | undefined {
		const head = `${this.prefix}-`;
		if (!id.startsWith(head)) return undefined;
		const matched = /^(\d+)(?:-cancel)?$/.exec(id.slice(head.length))?.[1];
		return matched === undefined ? undefined : Number(matched);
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
