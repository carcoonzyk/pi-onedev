/**
 * 一条已握手的 UDS 连接（pi-onedev#172）：帧读写、id 关联、取消帧、断连清理。
 *
 * 职责边界（"薄"就薄在这里）：**只做传输**（不解释业务、不缓存结果、不重试、不重放）；
 * **id 关联**（响应顺序任意，未知 id 计一次协议违规；合法取消的晚到响应走 voided，被保留
 * 窗口挤掉的走 evicted，两者都是一次性且有界）；**断连**（pending 全部以
 * DAEMON_DISCONNECTED 结束）；**取消**（AbortSignal -> cancel{requestId} 帧 + 本地立即 CANCELLED）。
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
import { armOpenBudget } from "./open-budget.js";

export type ConnectFn = (socketPath: string) => net.Socket;

/**
 * 一条协议违规的**结构化**原因（pi-onedev#176 / 决策 #170 观测口径）。
 *
 * 🔴 doctor 只读这里的字段，**不解析** `detail` 的子串：文本是给人看的，随文案漂移；
 * 「是不是因为淘汰窗口溢出」这件事必须以布尔字段回答（窗口溢出后 `protocolViolations`
 * 可能含合法晚到帧——是"可能"，不是精确归因）。
 */
export interface ProtocolViolation {
	/** `unknown-response-id` = 不认识的响应 id；`invalid-frame` = 帧畸形/超限/白名单拒绝。 */
	kind: "unknown-response-id" | "invalid-frame";
	/** 已脱敏的人读描述（与 `onViolation` 收到的文案同源）。 */
	detail: string;
	/** 违规发生**当时**淘汰窗口是否已溢出（单向 latch ⇒ 这是"可能性"标记，不是归因）。 */
	overflowPossible: boolean;
}

export interface ConnectionOptions {
	socketPath: string;
	/** 连接入口（默认 net.connect）；W3 的 ensureDaemon 从这里接管。 */
	connect?: ConnectFn;
	limits?: Partial<ProtocolLimits>;
	clientVersion?: string;
	/** 客户端侧协议违规计数回调（未知 id 响应 / 畸形帧 / 超限帧）。 */
	onViolation: (reason: string) => void;
	/**
	 * 建链 + 握手的**总预算**（默认 `open-budget.ts` 的 `DEFAULT_OPEN_TIMEOUT_MS` = 10s）。
	 *
	 * 🔴 没有预算时，"对端 accept 了却不回 hello"会让握手 promise 永久 pending，而 hello
	 * 这次调用又把 socket ref 住 ⇒ 宿主事件循环再也退不出去（pi-onedev#180 的同型缺陷换
	 * 一条路径复现）。超时以 CONNECT_TIMEOUT 结束并销毁 socket。
	 */
	openTimeoutMs?: number;
	/**
	 * 作废**这一次**建链尝试（客户端 close() 的唯一入口）。
	 *
	 * 建链途中被 abort ⇒ 就地 failAll（socket destroy + pending 以 DAEMON_DISCONNECTED
	 * 拒绝）；abort 之后**不会**有连接被交回调用方。
	 */
	signal?: AbortSignal;
}

/**
 * 「已作废 id」保留窗口的上限（pi-onedev#172 轮 2 / P2-3）。两个窗口（`voided` / `evicted`）
 * 共用它：作废 id 是一次性的，但对端可能永不回原 id（长命连接的常态），而每账号连接是
 * 进程级的、取消次数单调累加 ⇒ 无上界就是设计性泄漏。超出即 FIFO 淘汰最老的。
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
	/**
	 * 被保留窗口挤掉的 id（`voided` 溢出时的 FIFO 落点），**一次性**：命中即删 —— 轮 3 的序号
	 * 水位会永久放行重复帧（轮 4 / P2-2 换成精确 id）。
	 */
	private readonly evicted = new Set<string>();
	/** 第二层窗口是否曾丢过 id（溢出）：未知 id 的违规据此标注，与"窗口太小"可区分。 */
	private overflowed = false;
	/** 最近一条违规的结构化原因（W6 doctor 的观测位；只读快照，不参与判定）。 */
	private lastViolationRecord: ProtocolViolation | null = null;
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
		// 🔴 pi-onedev#180：**空闲**的 IPC 通道不得吊住宿主事件循环。这条连接刚建、尚无在途
		// 请求，所以先 unref；`call()` 在有在途请求时 ref 回来，最后一个请求落地后再 unref。
		// 无脑全 unref 是错的：请求在途时进程会直接退出，响应被静默丢弃（负控用例守着这一半）。
		socket.unref();
	}

	private readonly onViolation: (reason: string) => void;

	get alive(): boolean {
		return !this.closed;
	}

	/**
	 * 当前保留的已作废 id 数量（长命连接的内存上界）。
	 *
	 * 唯一消费者是 `test/guards/voided-bounded.guard.test.ts`（断言两层窗口都不越界）；
	 * **doctor 不消费它** —— 报告面的三项协议事实是 protocolViolations / evictedLateCount /
	 * evictedOverflowed（#176 验收项 1–3），别给这个 getter 挂"W6 观测位"的名头。
	 */
	get voidedCount(): number {
		return this.voided.size;
	}

	/** 淘汰窗口外晚到的合法帧计数（与 `protocolViolations` 分账；W6 doctor 观测位）。 */
	get evictedLateCount(): number {
		return this.lateAfterEviction;
	}

	/**
	 * 淘汰窗口是否已经溢出过（**单向 latch**；W6 doctor 观测位）。
	 *
	 * 只读、幂等、不改变任何计数：doctor 可以反复读，不需要也不允许为观测付费。
	 */
	get evictedOverflowed(): boolean {
		return this.overflowed;
	}

	/** 最近一条协议违规的结构化原因（未发生过为 null；W6 doctor 观测位）。 */
	get lastViolation(): ProtocolViolation | null {
		return this.lastViolationRecord;
	}

	/** 握手后拿到的 daemon instanceId（未握手为 undefined）。 */
	get instanceId(): string | undefined {
		return this.acknowledgedInstance;
	}

	static async open(options: ConnectionOptions): Promise<ProtocolConnection> {
		const limits: ProtocolLimits = { ...defaultLimits(), ...options.limits };
		const signal = options.signal;
		// 已经关闭/取消：一个字节都不发，也不留下 socket（幂等的空操作）。
		if (signal?.aborted) throw disconnectedError("client closed while connecting");
		const connect = options.connect ?? ((socketPath: string) => net.connect(socketPath));
		const socket = connect(options.socketPath);
		const connection = new ProtocolConnection(socket, limits, options.onViolation);
		socket.on("data", (chunk: Buffer) => connection.consume(chunk));
		socket.on("close", () => connection.failAll(disconnectedError()));
		socket.on("error", () => connection.failAll(disconnectedError()));
		// 🔴 建链途中的两种"收手"入口，都必须真的销毁这条半成品连接（r1 P1-2），并且必须
		// **成对**解除（r2 P1-1）。装置本体在 `uds/open-budget.ts`：预算是纯对象，于是"默认
		// 10s 到点""解除之后永不开火""解除之后不再响应 abort"都能用假时钟逐毫秒判，而不是靠
		// 整条子进程的耗时去间接观测。
		//  ① 调用方 close() ⇒ abort（pending 以 DAEMON_DISCONNECTED 结束）；
		//  ② 预算到点 ⇒ CONNECT_TIMEOUT（对端 accept 却不回帧时的唯一出路）。
		const releaseBudget = armOpenBudget({
			...(options.openTimeoutMs === undefined ? {} : { timeoutMs: options.openTimeoutMs }),
			...(signal === undefined ? {} : { signal }),
			onTimeout: (timeoutMs) => {
				connection.failAll(
					protocolError(
						"CONNECT_TIMEOUT",
						`daemon did not complete the protocol handshake within ${String(timeoutMs)}ms`,
						{ hint: "daemon 可能已卡死或 socket 上不是本协议的进程；下次调用会重新建连" }
					)
				);
			},
			onAbort: () => {
				connection.failAll(disconnectedError("client closed while connecting"));
			},
		});
		try {
			await connection.handshake(options.clientVersion);
			return connection;
		} finally {
			// 🔴 握手成功/失败都必须解除（唯一调用点）。漏掉这一行 ⇒ 计时器钉在**已握手**的
			// 连接上：10s 后按 CONNECT_TIMEOUT 打死一条健康连接（跨预算的在途请求被误判建链
			// 超时），并且把宿主事件循环多吊 10s —— #180 的同型缺陷，只是有界。
			releaseBudget();
		}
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
			// 有在途请求 ⇒ 事件循环必须活着等这一帧（pi-onedev#180 的另一半）。
			this.socket.ref();
		});
		const onAbort = () => {
			const entry = this.pending.get(id);
			if (entry === undefined) return;
			this.pending.delete(id);
			entry.detach();
			this.unrefIfIdle();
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
			// 🔴 淘汰窗口（轮 3 → 轮 4 / P2-2）：被挤出 `voided` 的 id 仍可能**合法**晚到（取消风暴里
			// 的 ack / 晚到响应）；判据是**精确 id + 命中即删** ⇒ 第二帧回到违规，`protocolViolations`
			// 恒只表示"不认识"。两层窗口都丢过 id 之后，违规消息标注可能溢出（轮 4 / W-6）。
			if (this.evicted.delete(response.id)) {
				this.lateAfterEviction += 1;
				return;
			}
			const detail = `unknown response id ${JSON.stringify(response.id.slice(0, 32))}`;
			const overflowPossible = this.overflowed;
			// 同一处既记结构化事实、又给出人读文案（一份判据，两种投影）。
			this.lastViolationRecord = { kind: "unknown-response-id", detail, overflowPossible };
			this.onViolation(`${detail}${overflowPossible ? " (window overflow possible)" : ""}`);
			return;
		}
		this.pending.delete(response.id);
		entry.detach();
		if (response.ok) entry.resolve(response.result);
		else entry.reject(errorFromWire(response.error));
		// 最后一个在途请求落地 ⇒ 回到"空闲"：不再吊住宿主事件循环（pi-onedev#180）。
		this.unrefIfIdle();
	}

	/** 登记一个作废 id，并淘汰超出 `VOIDED_ID_LIMIT` 的最老项（对端可能永不回原 id）。 */
	private rememberVoided(id: string): void {
		this.voided.add(id);
		while (this.voided.size > VOIDED_ID_LIMIT) {
			const oldest = this.voided.values().next();
			if (oldest.done === true) break;
			this.voided.delete(oldest.value);
			// 淘汰不是"忘掉"：这些 id 的晚到帧仍合法（保留窗口太小 ≠ 陌生 id），交给 evicted。
			this.markEvicted(oldest.value);
		}
	}

	/**
	 * 登记"被保留窗口挤掉的 id"，同样有界且 FIFO。保留的是 **id 身份本身**（含 `<id>-cancel`
	 * 形态）而非序号水位：ack 与晚到响应是各自独立的帧，只有身份能区分"同一次作废的第二帧"
	 * 与"另一个 id"；两层窗口都用尽后才退回违规（内存有限时窗口太小与陌生 id 的边界）。
	 */
	private markEvicted(id: string): void {
		this.evicted.add(id);
		while (this.evicted.size > VOIDED_ID_LIMIT) {
			const oldest = this.evicted.values().next();
			if (oldest.done === true) break;
			this.evicted.delete(oldest.value);
			this.overflowed = true;
		}
	}

	private violation(err: unknown): void {
		const error =
			err instanceof OneDevError
				? err
				: protocolError("PROTOCOL_VIOLATION", "daemon sent a malformed frame");
		this.lastViolationRecord = {
			kind: "invalid-frame",
			detail: error.message,
			overflowPossible: this.overflowed,
		};
		this.onViolation(error.message);
		this.failAll(error);
	}

	/**
	 * 没有在途请求时把 socket 交还给事件循环（pi-onedev#180）。
	 *
	 * 判据是 `pending` 的真实大小，不是调用方的心情：只要还有一帧在等，就保持 ref。
	 */
	private unrefIfIdle(): void {
		if (this.pending.size === 0 && !this.closed) this.socket.unref();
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
