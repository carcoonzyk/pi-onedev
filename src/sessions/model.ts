/**
 * 会话注册表的**数据模型与并发原语**（pi-onedev#173 轮 2）。
 *
 * 为什么单独成文件：`store.ts` 长到 340 行（超过 300 行健康基准线），而它的增长全部来自
 * 类型声明与一个通用互斥量——把它们留在状态机旁边会让"这条链为什么必须串行"淹没在实现里。
 * 这里只放**形状**与**串行化语义**，不放任何会话业务判据。
 */
import type { DirectOneDevClient } from "../client.js";
import type { SecretSink } from "../daemon/secrets.js";
import type { AccountDescriptor } from "../protocol/messages.js";
import type { HttpTransport } from "../runtime/transport.js";
import type { ResolvedAccount } from "../types.js";
import type { VaultFetcher } from "../vault.js";

export interface GenerationState {
	generation: number;
	sessionKey: string;
	fingerprint: string;
	descriptor: AccountDescriptor;
	client: DirectOneDevClient;
	/**
	 * 本代 scoped 连接池（pi-onedev#174；裁决 A「agent 仅归 generation 所有」）。
	 * 代际回收时由 store 关闭；关闭后本代不再接新请求（池自己回 RUNTIME_BUSY）。
	 */
	transport?: HttpTransport;
	inFlight: number;
	retired: boolean;
}

export interface ScopeState {
	scopeKey: string;
	counter: number;
	current: GenerationState;
	generations: Map<number, GenerationState>;
	refreshing: Promise<void> | null;
	/** 换代串行门（见下面的 `exclusive`）。 */
	mutex: Mutex;
	lastAuth: { ok: boolean; at: number; code?: string } | null;
}

export interface Admission {
	scopeKey: string;
	sessionKey: string;
	generation: number;
	descriptor: AccountDescriptor;
	client: DirectOneDevClient;
	release(): void;
}

export interface SessionStoreOptions {
	env?: NodeJS.ProcessEnv;
	fetcher?: VaultFetcher;
	now?: () => number;
	/**
	 * 凭证登记处（pi-onedev#173 轮 2 / P2-2）：daemon 注入**同一份**给日志脱敏、
	 * 错误脱敏与状态快照过滤。缺省自建（纯单测用）。
	 */
	secrets?: SecretSink;
	/**
	 * 每代传输端口的注入点（pi-onedev#174）。缺省 = 真 `createPool()`（每代一份 scoped 池）；
	 * 测试用它注入受控池参数或替身，生产路径不传。
	 */
	transport?: (ctx: { generation: number; account: ResolvedAccount }) => HttpTransport;
	/** 传给默认 `createPool()` 的参数（连接/活动/队列/超时/重试；都有安全上限）。 */
	poolOptions?: import("../daemon/pool.js").PoolOptions;
}

/** FIFO 互斥量：`tail` 是"当前持有者放行后会 resolve"的链。 */
export interface Mutex {
	tail: Promise<void>;
}

export function createMutex(): Mutex {
	return { tail: Promise.resolve() };
}

/**
 * 每条作用域的互斥量（轮 2 / P2-4）：所有"可能换代"的动作（准入、401 刷新、显式失效）
 * 都排在这条链上。没有它时，两个并发准入读到同一个新指纹会各建一代——generation 连跳，
 * 且凭证解析（会真的去 vault 取密钥）被重复执行。
 *
 * 语义是经典互斥量：每个申请者先把自己的 release 挂到链尾，等前一个 release 后才轮到它。
 * FIFO 而非"抢占"：先到的准入先换代，后来者拿到的是同一条链上的下一格。
 */
export async function exclusive<T>(mutex: Mutex, task: () => Promise<T>): Promise<T> {
	const previous = mutex.tail;
	let release: () => void = () => {};
	mutex.tail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await previous;
	try {
		return await task();
	} finally {
		release();
	}
}
