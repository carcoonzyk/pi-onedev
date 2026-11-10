/**
 * 账号会话注册表：代际隔离 + 401 单刷 + 显式失效（pi-onedev#173；决议 #167）。
 *
 * ---------------------------------------------------------------------------
 * 状态机（每个 scope 一份）
 * ---------------------------------------------------------------------------
 *   scope（配置来源 + selection，跨代稳定）
 *     └─ current  GenerationState { generation, fingerprint, descriptor, client, inFlight, retired }
 *          ├─ 指纹 = 身份内容（server/login/凭证来源/**凭证材料指纹**）
 *          └─ inFlight = 绑定**本代**的进行中请求数；归零才 dispose（"旧代无进行中请求后回收"）
 *
 * 三条准入纪律（每条都有对应守卫）：
 *  1. **每次准入重读配置**：`resolveDescriptor` 每次都 readFileSync + JSON.parse，无 mtime 缓存。
 *     配置损坏 ⇒ 直接抛 CONFIG_INVALID，**旧代不掩盖**。
 *  2. **换代只在指纹变化时发生**；进行中的请求**不换 Authorization**（它们持有自己那代的
 *     client 引用），新请求进新代。
 *  3. **401 单刷**：同一 scope 同时只有一个刷新在飞（`refreshing` 门），其余新认证请求**暂停**
 *     等待；刷新 = 重新解析凭证 + 新一代；每条请求最多重试**一次**（重试路径不再刷新）。
 */
import { DirectOneDevClient } from "../client.js";
import { type PoolOptions, createPool } from "../daemon/pool.js";
import { type SecretSink, createSecretSink } from "../daemon/secrets.js";
import { accountScopeKey, accountSessionKey } from "../protocol/account.js";
import type { AccountDescriptor } from "../protocol/messages.js";
import type { FailureCause } from "../runtime/failure.js";
import type { HttpTransport } from "../runtime/transport.js";
import type { ResolvedAccount } from "../types.js";
import { type VaultFetcher, resolveCredential } from "../vault.js";
import { credentialMaterialFingerprint, identityFingerprint } from "./identity.js";
import {
	type Admission,
	type GenerationState,
	type ScopeState,
	type SessionDiagnostic,
	type SessionStoreOptions,
	createMutex,
	exclusive,
} from "./model.js";
import { resolveDescriptor } from "./resolve.js";
import type { InvalidateResult, SessionSnapshot } from "./views.js";

/** 人读的错误摘要（诊断文本里不放堆栈，只放 message）。 */
function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class SessionStore {
	private readonly scopes = new Map<string, ScopeState>();
	/** 首建单飞的在飞表（scopeKey → 正在建的那个 scope）。 */
	private readonly creating = new Map<string, Promise<ScopeState>>();
	/** 已解析的凭证（只驻留内存）：daemon 返回错误/写日志前用它们脱敏。唯一登记处是 SecretSink。 */
	private readonly secrets: SecretSink;
	private readonly env: NodeJS.ProcessEnv;
	private readonly fetcher: VaultFetcher | undefined;
	private readonly now: () => number;
	/** 每代传输端口的工厂（pi-onedev#174）：真正的 `createPool()`，或测试注入的受控池。 */
	private readonly transportFactory: (ctx: {
		scopeKey: string;
		generation: number;
		account: ResolvedAccount;
	}) => HttpTransport;
	/** 代际回收诊断的唯一出口（裁决 A「失败留诊断」）；生产由 daemon 注入 log。 */
	private readonly onDiagnostic: (diag: SessionDiagnostic) => void;

	constructor(opts: SessionStoreOptions = {}) {
		this.env = opts.env ?? process.env;
		this.fetcher = opts.fetcher;
		this.now = opts.now ?? Date.now;
		this.secrets = opts.secrets ?? createSecretSink();
		this.onDiagnostic = opts.onDiagnostic ?? ((): void => {});
		const poolOptions: PoolOptions | undefined = opts.poolOptions;
		const callerOnEvent = poolOptions?.onEvent;
		this.transportFactory =
			opts.transport ??
			((ctx) =>
				createPool({
					env: this.env,
					...(poolOptions === undefined ? {} : poolOptions),
					// 🔴 池的关闭失败必须真的投递出去（轮 2 / P1-1）：生产唯一的 `createPool()` 调用
					// 就在这里。漏接 onEvent 的后果是"agent.close() 失败或超宽限 destroy 全程零诊断"，
					// 而注释还在宣称"由它自己的 onEvent 留诊断（不静默）"——注释与事实相反。
					onEvent: (event) => {
						callerOnEvent?.(event);
						this.reportCloseFailureByKey(ctx.scopeKey, ctx.generation, event.message);
					},
				}));
	}

	/** 每次 RPC 的准入：重读配置 → 判定代际 → 借出该代的 client（并在 finally 归还）。 */
	async admit(requested: AccountDescriptor): Promise<Admission> {
		const scopeKey = accountScopeKey(requested);
		let scope = this.scopes.get(scopeKey);
		if (scope === undefined) {
			// 首建也必须**单飞**（轮 2 / P2-4）：否则两个并发首次准入各建一代，后写的覆盖先写的，
			// 前一个 client 直接泄漏（它的凭证解析也白花一次）。
			scope = await this.createScope(scopeKey, requested);
		} else if (scope.refreshing !== null) {
			// 决议 #167 §3：刷新期间**暂停该会话的新认证请求**（只暂停，不取消）。
			await scope.refreshing;
		}
		const resolved = resolveDescriptor(requested, this.env);
		const material = credentialMaterialFingerprint(resolved.account);
		const fingerprint = identityFingerprint(resolved.descriptor, material);
		if (fingerprint !== scope.current.fingerprint) {
			// 换代的**唯一**入口：拿到互斥量后重新判定（别人可能刚换好同一代 ⇒ 直接复用）。
			await exclusive(scope.mutex, async () => {
				if (fingerprint === scope.current.fingerprint) return;
				await this.rotate(scope, resolved, fingerprint);
			});
		}
		const gen = scope.current;
		gen.inFlight += 1;
		const released = { done: false };
		return {
			scopeKey,
			sessionKey: gen.sessionKey,
			generation: gen.generation,
			descriptor: gen.descriptor,
			client: gen.client,
			release: () => {
				if (released.done) return;
				released.done = true;
				this.releaseGeneration(scope, gen);
			},
		};
	}

	/**
	 * 401 之后的一次刷新 + 重试（决议 #167 §3）。调用方只允许在**第一次** 401 时进来；
	 * 重试仍失败 ⇒ 原样抛出，**不再刷新**（单刷 = 有界，不是循环）。
	 */
	async refresh<T>(
		admission: Admission,
		retry: (client: DirectOneDevClient) => Promise<T>
	): Promise<T> {
		const scope = this.scopes.get(admission.scopeKey);
		if (scope === undefined)
			throw new Error("pi-onedev: session scope vanished during a 401 refresh");
		if (scope.refreshing !== null) {
			// 已有刷新在飞：等它完成，然后用**新的**当代 client 重试一次（不重复取密钥）。
			await scope.refreshing;
			return retry(scope.current.client);
		}
		const gate = exclusive(scope.mutex, () =>
			this.rotateAfterUnauthorized(scope, admission.descriptor)
		);
		scope.refreshing = gate.then(
			() => undefined,
			() => undefined
		);
		try {
			await gate;
		} finally {
			scope.refreshing = null;
		}
		return retry(scope.current.client);
	}

	async invalidate(requested: AccountDescriptor): Promise<InvalidateResult> {
		const scopeKey = accountScopeKey(requested);
		const scope = this.scopes.get(scopeKey);
		if (scope === undefined)
			return {
				invalidated: true,
				sessionKey: accountSessionKey(requested),
				generation: 0,
				retiredGenerations: 0,
				inFlight: 0,
			};
		const resolved = resolveDescriptor(requested, this.env);
		const material = credentialMaterialFingerprint(resolved.account);
		// 显式失效 = **无条件换代**：删凭证（重新解析）+ 清 me 缓存（新 client）+ 重置代际状态。
		// 进行中的请求不强取消：它们还持有旧 client 的引用，release 时才 dispose。
		const fingerprint = identityFingerprint(resolved.descriptor, material);
		await exclusive(scope.mutex, () => this.rotate(scope, resolved, fingerprint, true));
		return {
			invalidated: true,
			sessionKey: scope.current.sessionKey,
			generation: scope.current.generation,
			retiredGenerations: this.retiredCount(scope),
			inFlight: scope.current.inFlight,
		};
	}

	/**
	 * 记一次认证结果（含**结构化**病因：code / phase / attempts）。
	 *
	 * 只收病因对象而不是 code 字符串：doctor 要分开呈现"最近错误阶段与尝试次数"，
	 * 而这两件事只在 `FailureCause` 里，字符串里没有（也不再被解析）。
	 */
	noteAuth(admission: Admission, ok: boolean, cause?: FailureCause): void {
		const scope = this.scopes.get(admission.scopeKey);
		if (scope === undefined) return;
		scope.lastAuth =
			cause === undefined
				? { ok, at: this.now() }
				: {
						ok,
						at: this.now(),
						code: cause.code,
						phase: cause.phase,
						attempts: cause.attempts,
					};
	}

	snapshot(): SessionSnapshot[] {
		return [...this.scopes.values()].map((scope) => {
			const metrics = scope.current.client.metricsSnapshot();
			return {
				sessionKey: scope.current.sessionKey,
				scopeKey: scope.scopeKey,
				generation: scope.current.generation,
				configPath: scope.current.descriptor.configPath,
				server: scope.current.descriptor.server,
				login: scope.current.descriptor.login,
				credentialKind: scope.current.descriptor.credential.kind,
				inFlight: scope.current.inFlight,
				retiredGenerations: this.retiredCount(scope),
				closeFailures: scope.closeFailures,
				me: { ...metrics.me },
				credentialResolutions: metrics.credentialResolutions,
				queue: { ...metrics.queue },
				...(metrics.pool === undefined ? {} : { pool: { ...metrics.pool } }),
				// me 缓存年龄的唯一事实源：客户端自己的写入时刻（没写过 ⇒ null，不编造 TTL）。
				meCachedAt: scope.current.client.meCacheStamp(),
				lastAuth: scope.lastAuth,
			};
		});
	}

	/** 已解析的凭证清单（唯一用途：daemon 侧脱敏；永不进入 wire / 日志 / 状态快照）。 */
	knownSecrets(): readonly string[] {
		return this.secrets.all();
	}

	/**
	 * 进程收尾：释放全部 client 的计量订阅 + **关闭每一代的 scoped 池**（pi-onedev#174）。
	 *
	 * 🔴 从同步 dispose 改为幂等异步清理（裁决 A 的落地要求）：agent.close() 是异步的，
	 * 同步"调用即忘"会让 daemon 在自己的 shutdown 里假装清理完成。close() 本身幂等且不抛，
	 * 关闭失败由池的 onEvent 留诊断。
	 */
	async disposeAll(): Promise<void> {
		const closes: Array<Promise<void>> = [];
		for (const scope of this.scopes.values()) {
			for (const gen of scope.generations.values()) {
				gen.client.dispose();
				// 逐代关闭、逐代上报：`Promise.all` 只等，不替任何一代的失败说话。
				closes.push(this.closeTransport(scope, gen));
			}
			scope.generations.clear();
		}
		// 🔴 轮 3 / P2-1：**先等关完再摘作用域**。关闭失败的上报要给该作用域累计
		// `closeFailures`（doctor 的只读事实源），而计数按 scopeKey 查表——先 clear 再
		// await 会让 shutdown 路径上的每一次失败都记成 0（诊断有、计数没，两本账矛盾；
		// prod-evidence-r2.json 的「2 条诊断 vs closeFailures 1」就是它的显形）。
		await Promise.all(closes);
		this.scopes.clear();
	}

	/** 作用域首建的单飞（并发首次准入共用同一次凭证解析与同一个 client）。 */
	private async createScope(scopeKey: string, requested: AccountDescriptor): Promise<ScopeState> {
		const pending = this.creating.get(scopeKey);
		if (pending !== undefined) return pending;
		const created = (async (): Promise<ScopeState> => {
			const resolved = resolveDescriptor(requested, this.env);
			const first = await this.buildGeneration(resolved, 1, scopeKey);
			const scope: ScopeState = {
				scopeKey,
				counter: 1,
				current: first,
				generations: new Map([[first.generation, first]]),
				refreshing: null,
				mutex: createMutex(),
				closeFailures: 0,
				lastAuth: null,
			};
			this.scopes.set(scopeKey, scope);
			return scope;
		})();
		this.creating.set(scopeKey, created);
		try {
			return await created;
		} finally {
			// 失败（例如 vault locked）不得把后续准入永久钉死在这个 rejected promise 上。
			this.creating.delete(scopeKey);
		}
	}

	private retiredCount(scope: ScopeState): number {
		let n = 0;
		for (const gen of scope.generations.values()) if (gen.retired) n += 1;
		return n;
	}

	private async rotateAfterUnauthorized(
		scope: ScopeState,
		requested: AccountDescriptor
	): Promise<void> {
		const resolved = resolveDescriptor(requested, this.env);
		const material = credentialMaterialFingerprint(resolved.account);
		// 无条件换代：即使指纹没变，也必须**重新取密钥**（401 的真实含义就是"当前密钥不被接受"）。
		await this.rotate(scope, resolved, identityFingerprint(resolved.descriptor, material), true);
	}

	private async buildGeneration(
		resolved: { account: ResolvedAccount; descriptor: AccountDescriptor },
		generation: number,
		scopeKey: string
	): Promise<GenerationState> {
		// 🔴 凭证只在**换代**时解析（不轮询 vault）：vault 故障保留病因码（CREDENTIAL_LOCKED 等）。
		const credential = await resolveCredential(resolved.account, this.fetcher);
		this.secrets.add(credential);
		// 🔴 每代一份 scoped 池（agent 仅归 generation 所有）：活动/队列/真实建连/重试都归本代。
		const transport = this.transportFactory({ scopeKey, generation, account: resolved.account });
		const client = new DirectOneDevClient({ ...resolved.account, token: credential }, transport);
		return {
			generation,
			sessionKey: accountSessionKey(resolved.descriptor),
			fingerprint: identityFingerprint(
				resolved.descriptor,
				credentialMaterialFingerprint(resolved.account)
			),
			descriptor: resolved.descriptor,
			client,
			transport,
			inFlight: 0,
			retired: false,
		};
	}

	private async rotate(
		scope: ScopeState,
		resolved: { account: ResolvedAccount; descriptor: AccountDescriptor },
		fingerprint: string,
		force = false
	): Promise<void> {
		if (!force && fingerprint === scope.current.fingerprint) return;
		const next = await this.buildGeneration(resolved, scope.counter + 1, scope.scopeKey);
		scope.counter = next.generation;
		const previous = scope.current;
		scope.current = next;
		scope.generations.set(next.generation, next);
		if (previous !== undefined) {
			previous.retired = true;
			this.disposeIfDrained(scope, previous);
		}
	}

	private releaseGeneration(scope: ScopeState, gen: GenerationState): void {
		gen.inFlight = Math.max(0, gen.inFlight - 1);
		this.disposeIfDrained(scope, gen);
	}

	private disposeIfDrained(scope: ScopeState, gen: GenerationState): void {
		if (!gen.retired || gen.inFlight > 0) return;
		if (!scope.generations.has(gen.generation)) return;
		gen.client.dispose();
		scope.generations.delete(gen.generation);
		// 旧代排空后的唯一回收点（决议 #168 §3）：先摘引用（幂等，重复调用返回同一 promise），
		// 再关闭该代池。`closeTransport` 自带失败上报，**不会**把 reject 漏进事件循环。
		void this.closeTransport(scope, gen);
	}

	/**
	 * 代际回收的**唯一**关闭入口（裁决 A「同步 dispose → 幂等异步清理、失败留诊断」）。
	 *
	 * `close()` 在端口契约里是 no-throw，但注入端口与 agent 都可能在关闭时违约/超宽限。
	 * 任何失败都必须变成一条诊断（daemon 日志 + 快照计数）——轮 1 的 P1-1 正是
	 * `.catch(() => {})` 把生产路径上的关闭失败吞成了"静默成功"。
	 *
	 * 先摘引用再关：并发的 disposeIfDrained/disposeAll 不会重复关（第二次拿到 undefined
	 * 直接 resolve），所以 close 天然幂等。
	 */
	private closeTransport(scope: ScopeState, gen: GenerationState): Promise<void> {
		const transport = gen.transport;
		gen.transport = undefined;
		if (transport === undefined) return Promise.resolve();
		let closing: Promise<void>;
		try {
			closing = transport.close();
		} catch (err) {
			// 🔴 轮 3 / P2-2：`.then(onOk, onErr)` 只接 reject，接不住**同步 throw**。
			// 端口契约写的是"close 幂等且不抛"，但契约不是运行时保证：同步抛若漏出去，
			// `disposeAll()` 自己会抛（违反它"自身不抛"的契约），且诊断一条都不留。
			this.reportCloseFailure(
				scope,
				gen.generation,
				`transport.close threw: ${describeError(err)}`
			);
			return Promise.resolve();
		}
		return closing.then(
			() => undefined,
			(err: unknown) => {
				this.reportCloseFailure(
					scope,
					gen.generation,
					`transport.close rejected: ${describeError(err)}`
				);
			}
		);
	}

	/**
	 * 回收失败的**唯一**上报点：计数进快照（doctor 只读）、文本进 onDiagnostic（daemon 日志）。
	 *
	 * 收 **scope 对象**而不是 scopeKey（轮 3 / P2-1）：计数口径不得依赖"作用域此刻还在不在
	 * map 里"。disposeAll 的关闭发生在 shutdown 路径上，那里的准入早已结束——查表计数会让
	 * "本作用域观测到的回收失败次数"变成 0，而诊断照样飞出去。
	 */
	private reportCloseFailure(scope: ScopeState, generation: number, detail: string): void {
		scope.closeFailures += 1;
		this.onDiagnostic({
			kind: "pool-close-error",
			scopeKey: scope.scopeKey,
			generation,
			detail,
		});
	}

	/**
	 * 池 `onEvent` 的上报入口：那里只有 scopeKey（`createPool` 在建代时还没有 ScopeState）。
	 * 这条路径的失败发生在**作用域存活期**（换代排空、旧代回收），所以查表是成立的；
	 * shutdown 路径一律走上面那个收对象的版本。
	 */
	private reportCloseFailureByKey(scopeKey: string, generation: number, detail: string): void {
		const scope = this.scopes.get(scopeKey);
		if (scope !== undefined) scope.closeFailures += 1;
		this.onDiagnostic({ kind: "pool-close-error", scopeKey, generation, detail });
	}
}
