/**
 * 薄 UDS 客户端（pi-onedev#172）：只做 IPC + 编解码 + id 关联 + 取消，**零业务逻辑**。
 *
 * 三条刻意的边界：
 *  1. **分页循环不在这里**（`runtime/paging.ts` 的 pagedThrough）：UDS 侧只提供"取一页"，
 *     否则就是第二份分页实现，Direct/UDS 同构断言会变成"两套实现各自看起来都对"。
 *  2. **不缓存 me**：身份缓存的 owner 是 daemon 的账号会话（决议 #167），客户端只是转发。
 *     于是 `me()` 里 `me` 三本账（attempts/ok/cacheHits）保持 W1 形状的真实零（W3 接线）。
 *  3. **不重试、不重放**：连接断了就以 DAEMON_DISCONNECTED 结束（写请求尤其），
 *     下一次调用是一次**新**调用，由调用方决定。
 *
 * 计量口径（W2）：`requests`/`latencyMs` 记**客户端真实发出的 RPC**（request / me 两类，
 * 每一条都对应 daemon 侧一次上游动作）；`credentialResolutions` 与 `me.upstream*` 恒 0 ——
 * 那是 daemon 进程的事实，W3 通过 runtime.status / 会话描述接线，这里不编造数字。
 * `connections.observed` 仍是 W1 的 undici 建连账（UDS 不产生 undici 连接）。
 */
import { decodeBase64Binary, encodeBase64Binary } from "../protocol/binary.js";
import { cancelledError, disconnectedError, protocolError } from "../protocol/errors.js";
import { errorFromWire } from "../protocol/errors.js";
import { type ProtocolLimits, defaultLimits } from "../protocol/limits.js";
import { type MeCallFacts, readMeEnvelope } from "../protocol/me-result.js";
import { DOWNLOAD_CAPABILITY, STATUS_STREAM_CAPABILITY } from "../protocol/messages.js";
import type { AccountDescriptor, RequestResult, SessionDescription } from "../protocol/messages.js";
import type {
	ClientMetricsSnapshot,
	HttpMethod,
	OneDevClientContract,
	PagedResult,
	Query,
	ReadOptions,
	RequestOptions,
	SiteDownloadResult,
} from "../runtime/contract.js";
import { assertSafeDownloadPath } from "../runtime/download-path.js";
import {
	assertCleanStringBody,
	assertSafeApiPath,
	sanitizeCredential,
} from "../runtime/http-wire.js";
import { type ClientMetrics, acquireClientMetrics, normalizeServer } from "../runtime/metrics.js";
import { PAGE_SIZE, pagedThrough } from "../runtime/paging.js";
import { assertDownloadResult } from "../runtime/site-download.js";
import type { User } from "../types.js";
import { type ConnectFn, ProtocolConnection, type ProtocolViolation } from "./connection.js";
import { releaseLiveClient } from "./live-clients.js";
import type { RuntimeStatus } from "./server.js";

export interface UdsClientOptions {
	socketPath: string;
	/** 无 token 的规范化账号描述：每次 RPC 携带（daemon 据此派生会话键并重校验配置）。 */
	account: AccountDescriptor;
	/** 连接入口（默认 net.connect(socketPath)）；W3 的 ensureDaemon 从这里接管。 */
	connect?: ConnectFn;
	limits?: Partial<ProtocolLimits>;
	/**
	 * 建链+握手的**总预算**（毫秒，默认 10000）。
	 *
	 * 病史（r1 P1-2）：`ProtocolConnection.open` 既不接受取消、也没有任何时间预算 ——
	 * 对端 accept 了却不回 `hello`（doctor 的 `withTimeout` 之后正是这种形态）时，
	 * 客户端的握手 promise 永久 pending，socket 还被 hello 这次调用 ref 住 ⇒
	 * 进程挂死，#180 的同型缺陷换了条路径复现。
	 */
	openTimeoutMs?: number;
}

/** 连接级只读观测（W6 doctor 的消费面；全部非秘密、全部幂等读）。 */
export interface ClientObservation {
	/** 当前是否有一条已握手的连接（false ⇒ 其余字段是"没发生过"的真实零）。 */
	connected: boolean;
	/** 客户端侧协议违规计数（未知 id 响应 / 畸形帧 / 超限帧）。 */
	protocolViolations: number;
	/** 最近一条违规的结构化原因（未发生过为 null）。 */
	lastViolation: ProtocolViolation | null;
	/** **被挤出保留窗口后仍属合法**的晚到帧计数（与违规分账）。 */
	evictedLateCount: number;
	/** 淘汰窗口溢出的单向 latch。 */
	evictedOverflowed: boolean;
}

/** JSON 可序列化的业务结果（daemon 只能回 JSON；二进制单独走 ArrayBuffer）。 */
type JsonResult = string | number | boolean | null | JsonResult[] | { [key: string]: JsonResult };

export class UdsOneDevClient implements OneDevClientContract {
	readonly server: string;
	readonly accountName: string;
	private readonly options: UdsClientOptions;
	private readonly limits: ProtocolLimits;
	private readonly metrics: ClientMetrics;
	private conn: ProtocolConnection | null = null;
	private connecting: Promise<ProtocolConnection> | null = null;
	/**
	 * 当前这一次建链尝试的作废开关（pi-onedev#180 / r1 P1-2）。
	 *
	 * `connecting` 只记住 promise，**不能**叫停它；对端 accept 了却不回 hello 时，
	 * 那条握手的 pending 与它 ref 住的 socket 会一直留在事件循环里。close() 必须有一条
	 * 真能"掐断进行中建链"的通道 —— 就是这个 controller。
	 */
	private attemptAbort: AbortController | null = null;
	private violations = 0;
	/**
	 * 能力探测的**单次**事实（pi-onedev#192 download / #265 request.status-frames）：
	 * 成功的会话描述缓存、失败清空。旧 daemon 在这里被点名拒绝，而不是收到 unknown op / 协议违规。
	 */
	private sessionDescription: Promise<SessionDescription> | null = null;
	/**
	 * 关闭代数（pi-onedev#180）：`close()` 自增。一次建连若跨越了一次关闭，就**不许**把结果
	 * 装回 `this.conn`（否则"关闭"之后 socket 被复活，fd 与连接双泄漏）。
	 */
	private epoch = 0;

	constructor(options: UdsClientOptions) {
		this.options = options;
		this.limits = { ...defaultLimits(), ...options.limits };
		this.server = normalizeServer(options.account.server);
		this.accountName = options.account.login;
		this.metrics = acquireClientMetrics(this.server, this.accountName);
	}

	/** 客户端侧协议违规计数（未知 id 响应 / 畸形帧 / 超限帧）。 */
	get protocolViolations(): number {
		return this.violations;
	}

	/**
	 * 连接级只读观测快照（pi-onedev#176 / 决策 #170）。
	 *
	 * 三条刻意的边界：
	 *  1. **纯读**：不建连、不发帧、不改计数——doctor 反复读不得影响被观测对象
	 *     （"数值为只读快照、不因 doctor 检查而改变"）。
	 *  2. **结构化**：窗口溢出是布尔 latch、最近违规是判别式对象；doctor 因此永远不需要
	 *     对错误字符串做 substring 判别（那是 #176 明确禁止的口径）。
	 *  3. **"没测到" ≠ "测到 0"**：未建连时 `connected:false`，其余字段是**真实的零**
	 *     （真的没发生过），调用方据此决定说"未观测"还是"观测到 0"。
	 */
	observation(): ClientObservation {
		const conn = this.conn;
		// 可选链 + 严格布尔：`observation()` 的 connected 必须是 boolean（undefined 不在契约里）。
		const alive = conn?.alive === true;
		return {
			connected: alive,
			protocolViolations: this.violations,
			lastViolation: alive ? conn.lastViolation : null,
			evictedLateCount: alive ? conn.evictedLateCount : 0,
			evictedOverflowed: alive ? conn.evictedOverflowed : false,
		};
	}

	/**
	 * 脱敏：客户端**不持有 token**（token 只在 daemon），所以这里唯一可能需要在输出里
	 * 抹掉的是 vaultKey 名字。身份字段（login / server）不是秘密，doctor 可以显示。
	 */
	mask(text: string): string {
		const vaultKey = this.options.account.credential.vaultKey;
		return vaultKey === undefined ? text : sanitizeCredential(text, [vaultKey]);
	}

	async request(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<unknown> {
		// 早失败（与 Direct 同一个路径判据）；服务端仍会以同一判据再校验一次。
		let safePath: string;
		try {
			safePath = assertSafeApiPath(path);
		} catch {
			throw protocolError(
				"PROTOCOL_VIOLATION",
				"blocked unsafe API path: request path failed the shared path guard"
			);
		}
		// 保留 W1 的 WIRE_HYGIENE 分类：字符串体二次编码在**发出前**就拦住。
		if (typeof opts.body === "string") assertCleanStringBody(opts.body);
		const payload: Record<string, unknown> = {
			account: this.options.account,
			method,
			path: safePath,
		};
		if (opts.query !== undefined) payload.query = opts.query;
		if (opts.body instanceof Uint8Array) {
			payload.bodyBase64 = encodeBase64Binary(opts.body, this.limits);
		} else if (opts.body !== undefined) {
			payload.body = opts.body;
		}
		if (opts.contentType !== undefined) payload.contentType = opts.contentType;
		if (opts.binary === true) payload.binary = true;
		if (opts.statusStream !== undefined) payload.statusStream = [...opts.statusStream];
		// 能力门控：老 daemon 会把未知字段拒成 PROTOCOL_VIOLATION；先点名 DAEMON_INCOMPATIBLE。
		if (opts.statusStream !== undefined) await this.requireCapability(STATUS_STREAM_CAPABILITY);

		const started = performance.now();
		try {
			const conn = await this.connection(opts.signal);
			const result = await conn.call(
				"request",
				payload,
				opts.signal === undefined ? {} : { signal: opts.signal }
			);
			return this.decodeResult(result, opts.binary === true);
		} finally {
			this.metrics.recordRequest(method, performance.now() - started);
		}
	}

	get<T = unknown>(path: string, query?: Query, options: ReadOptions = {}): Promise<T> {
		return this.request("GET", path, {
			query,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		}) as Promise<T>;
	}

	post(path: string, body?: unknown, query?: Query): Promise<unknown> {
		return this.request("POST", path, { body, query });
	}

	put(path: string, body?: unknown): Promise<unknown> {
		return this.request("PUT", path, { body });
	}

	del(path: string): Promise<unknown> {
		return this.request("DELETE", path, {});
	}

	/** 分页循环走共享实现（runtime/paging.ts）；这里只把"取一页"翻译成一次 RPC。 */
	getPagedResult<T>(
		path: string,
		query: Query = {},
		limit?: number,
		options: ReadOptions = {}
	): Promise<PagedResult<T>> {
		const start = typeof query.offset === "number" ? query.offset : 0;
		const signal = options.signal;
		// 🔴 每页 RPC 也带 signal（P2-1）：页内取消 ⇒ `cancel{requestId}` 帧 ⇒ daemon 侧该
		// 请求自己的 controller ⇒ 下游 fetch。页间取消由 pagedThrough 的检查负责。
		const fetchPage = async (offset: number, count: number): Promise<T[]> =>
			this.get<T[]>(path, { ...query, offset, count }, options);
		return pagedThrough<T>(fetchPage, {
			start,
			limit,
			pageSize: PAGE_SIZE,
			...(signal === undefined ? {} : { signal }),
		});
	}

	async getPaged<T>(
		path: string,
		query: Query = {},
		limit?: number,
		options: ReadOptions = {}
	): Promise<T[]> {
		return (await this.getPagedResult<T>(path, query, limit, options)).items;
	}

	/**
	 * 当前认证用户。**每次调用都是一次 RPC**（不缓存）：daemon 才是身份缓存的 owner
	 * （决议 #167 的账号会话），客户端侧缓存会让"配置换代"看见旧身份。
	 */
	async me(signal?: AbortSignal): Promise<User> {
		const started = performance.now();
		try {
			const conn = await this.connection(signal);
			const result = await conn.call(
				"me",
				{ account: this.options.account },
				signal === undefined ? {} : { signal }
			);
			// 🔴 缓存 owner 是 daemon ⇒ 只有它能说"这次是命中还是打上游"。带上信封时把**本次**事实
			// 记进客户端三本账，于是 Direct / UDS 的 `metricsSnapshot().me` 逐字段一致（#173 验收项）；
			// 不带信封（W2 测试替身）则保持"客户端不记账"的旧行为。
			const envelope = readMeEnvelope(result);
			if (envelope === null) return result as User;
			// 🔴 先入账、再处理结果（轮 3 / P2-1）：失败信封同样带账，否则"401 刷新后重试失败"
			// 这类真实形态会让客户端账停在 0 而 daemon 账是 2。
			this.recordMeFacts(envelope.me);
			if (envelope.error !== undefined) throw errorFromWire(envelope.error);
			return envelope.user as User;
		} finally {
			this.metrics.recordRequest("GET", performance.now() - started);
		}
	}

	/**
	 * 把 daemon 的**本次**账原样折进客户端这三本账（pi-onedev#173 验收项 / 轮 2 P1-2）。
	 *
	 * 🔴 必须按 `attempts` / `ok` / `cacheHits` 的**真实次数**入账，不能按"这次调用成功了吗"
	 * 入账：一次 me RPC 可能在 401 后重试一次 ⇒ attempts 2、ok 1。按 1/1 入账会让客户端与
	 * daemon 的两本账互相矛盾（轮 1 的实测反例），而这三本账正是 doctor 在 UDS 路径上的仪器。
	 *
	 * 上界是防御性的：单次 me RPC 至多 2 次上游尝试（首发 + 单刷重试一次），这里给 8 的余量，
	 * 保证对端返回 NaN/Infinity/溢出值时本进程不会进无界循环。
	 */
	private recordMeFacts(facts: MeCallFacts): void {
		const cap = 8;
		const count = (value: number): number =>
			Number.isFinite(value) ? Math.max(0, Math.min(cap, Math.trunc(value))) : 0;
		for (let i = 0; i < count(facts.cacheHits); i += 1) this.metrics.recordMeCacheHit();
		for (let i = 0; i < count(facts.attempts); i += 1) this.metrics.recordMeAttempt();
		for (let i = 0; i < count(facts.ok); i += 1) this.metrics.recordMeOk();
	}

	metricsSnapshot(): ClientMetricsSnapshot {
		return this.metrics.snapshot();
	}

	/**
	 * 站点文件落盘下载（pi-onedev#192）：把 `/~downloads/...` 交给 daemon 的 `download` op。
	 *
	 * 客户端**不持有凭证**，也不把字节拉回本进程：daemon 落盘后只回一个短描述。
	 * 入站/出站两侧都跑同一份路径白名单（runtime/download-path.ts）。
	 */
	async downloadSitePath(sitePath: string, options: ReadOptions = {}): Promise<SiteDownloadResult> {
		// 早失败：与 daemon 入站校验同一份白名单（本进程也能给出 VALIDATION，而不必等一个坏帧）。
		const safePath = assertSafeDownloadPath(sitePath);
		await this.requireDownloadCapability();
		const started = performance.now();
		try {
			const conn = await this.connection(options.signal);
			const result = await conn.call(
				"download",
				{ account: this.options.account, path: safePath },
				options.signal === undefined ? {} : { signal: options.signal }
			);
			// 回来的 JSON 是**未知输入**：字段类型与「path 真在 root 下」都在这里再判一次。
			return assertDownloadResult(result);
		} finally {
			this.metrics.recordRequest("GET", performance.now() - started);
		}
	}

	/**
	 * 旧 daemon 必须在**发帧前**被点名拒绝。
	 *
	 * 判据是**能力名**（决议：客户端按 capabilities 判断，不按版本号猜）。没有这道闸，
	 * 老 daemon 会把 download 当成 unknown op、把 statusStream 当成协议违规 —— 一个协议
	 * 违规病因而非"你该升级 daemon"，调用方拿到的行动指引是错的。
	 *
	 * 缓存：成功的会话描述只取一次（失败不缓存，下一次调用重新探测，daemon 升级后无需
	 * 重建客户端）。
	 */
	private async requireCapability(name: string): Promise<void> {
		this.sessionDescription ??= this.describeSession();
		let desc: SessionDescription;
		try {
			desc = await this.sessionDescription;
		} catch (err) {
			this.sessionDescription = null;
			throw err;
		}
		const capabilities = Array.isArray(desc.capabilities) ? desc.capabilities : [];
		if (!capabilities.includes(name)) {
			throw protocolError(
				"DAEMON_INCOMPATIBLE",
				`daemon does not advertise ${name}: it predates this capability (restart/upgrade the daemon and retry)`
			);
		}
	}

	private requireDownloadCapability(): Promise<void> {
		return this.requireCapability(DOWNLOAD_CAPABILITY);
	}

	async describeSession(): Promise<SessionDescription> {
		const conn = await this.connection();
		// 边界解析：wire 结果在协议层已校验过结构，这里只做类型收窄。
		return (await conn.call("session.describe", {
			account: this.options.account,
		})) as SessionDescription;
	}

	async runtimeStatus(): Promise<RuntimeStatus> {
		const conn = await this.connection();
		return (await conn.call("runtime.status", {})) as RuntimeStatus;
	}

	async invalidateSession(): Promise<unknown> {
		const conn = await this.connection();
		return conn.call("session.invalidate", { account: this.options.account });
	}

	/**
	 * 客户端收尾（宿主 `agent_settled` / `session_shutdown` / 测试收尾）：pending 以
	 * DAEMON_DISCONNECTED 结束（pi-onedev#180）。
	 *
	 * 三条契约：
	 *  - **可达**：宿主收尾钩子经 `uds/live-clients.ts` 注册表调到每一个在册客户端；
	 *  - **幂等**：重复调用是无害的空操作（conn 已 null、metrics.dispose() 自带 released 位、
	 *    注册表摘除对未登记项返回 false）——"不重复销毁"；
	 *  - **不复活**：关闭期间正在建的那条连接在落地时会看到 epoch 变了，就地销毁并报断开，
	 *    绝不写回 `this.conn`。
	 */
	close(): void {
		this.epoch += 1;
		// 🔴 r1 P1-2：**在建/握手中**的连接也必须被终止。只清字段是不够的 —— 对端 accept 了
		// 却不回 hello 时（doctor 的 withTimeout 之后正是这种形态），hello 的 pending 会永久
		// 挂着并继续 ref 住 socket，close() 之后进程仍然退不出去。
		this.attemptAbort?.abort();
		this.attemptAbort = null;
		this.conn?.close();
		this.conn = null;
		this.connecting = null;
		this.metrics.dispose();
		// 已关闭的对象不该再被收尾扫到（对未登记项是空操作）。
		releaseLiveClient(this);
	}

	private async connection(signal?: AbortSignal): Promise<ProtocolConnection> {
		if (this.conn?.alive === true) return this.conn;
		let attempt = this.connecting;
		if (attempt === null) {
			const epoch = this.epoch;
			const abort = new AbortController();
			this.attemptAbort = abort;
			attempt = ProtocolConnection.open({
				socketPath: this.options.socketPath,
				...(this.options.connect === undefined ? {} : { connect: this.options.connect }),
				limits: this.limits,
				...(this.options.openTimeoutMs === undefined
					? {}
					: { openTimeoutMs: this.options.openTimeoutMs }),
				signal: abort.signal,
				onViolation: () => {
					this.violations += 1;
				},
			}).then(
				(conn) => {
					if (this.attemptAbort === abort) this.attemptAbort = null;
					// 🔴 关闭跨越了这次建连 ⇒ 就地销毁，绝不写回 this.conn（pi-onedev#180）。
					if (this.epoch !== epoch) {
						conn.close();
						throw disconnectedError("client closed while connecting");
					}
					this.conn = conn;
					if (this.connecting === attempt) this.connecting = null;
					return conn;
				},
				(err: unknown) => {
					if (this.attemptAbort === abort) this.attemptAbort = null;
					if (this.connecting === attempt) this.connecting = null;
					throw err;
				}
			);
			this.connecting = attempt;
			// close() 可能在任何时刻 abort 掉这次尝试；若此刻没有调用方在 await（例如收尾钩子
			// 关掉一个被放弃的客户端），拒绝必须被标记为已处理，不能变成 unhandled rejection。
			void attempt.catch(() => undefined);
		}
		const conn = await attempt;
		if (signal?.aborted) throw cancelledError();
		return conn;
	}

	private decodeResult(result: unknown, binary: boolean): JsonResult | ArrayBuffer {
		const record =
			typeof result === "object" && result !== null
				? (result as RequestResult)
				: ({} as RequestResult);
		if (!binary) return record.body as JsonResult;
		if (typeof record.binaryBase64 !== "string")
			throw protocolError(
				"PROTOCOL_VIOLATION",
				"daemon returned no binary payload for a binary request"
			);
		const bytes = decodeBase64Binary(record.binaryBase64, this.limits);
		// 复制进全新的 ArrayBuffer：Node 的 Buffer 可能坐在 SharedArrayBuffer 上，
		// 直接把 .buffer 交出去会违反契约里的 ArrayBuffer 语义。
		const out = new ArrayBuffer(bytes.byteLength);
		new Uint8Array(out).set(bytes);
		return out;
	}
}
