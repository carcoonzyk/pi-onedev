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
import { type SecretSink, createSecretSink } from "../daemon/secrets.js";
import { accountScopeKey, accountSessionKey } from "../protocol/account.js";
import type { AccountDescriptor } from "../protocol/messages.js";
import type { ResolvedAccount } from "../types.js";
import { type VaultFetcher, resolveCredential } from "../vault.js";
import { credentialMaterialFingerprint, identityFingerprint } from "./identity.js";
import {
	type Admission,
	type GenerationState,
	type ScopeState,
	type SessionStoreOptions,
	createMutex,
	exclusive,
} from "./model.js";
import { resolveDescriptor } from "./resolve.js";
import type { InvalidateResult, SessionSnapshot } from "./views.js";

export class SessionStore {
	private readonly scopes = new Map<string, ScopeState>();
	/** 首建单飞的在飞表（scopeKey → 正在建的那个 scope）。 */
	private readonly creating = new Map<string, Promise<ScopeState>>();
	/** 已解析的凭证（只驻留内存）：daemon 返回错误/写日志前用它们脱敏。唯一登记处是 SecretSink。 */
	private readonly secrets: SecretSink;
	private readonly env: NodeJS.ProcessEnv;
	private readonly fetcher: VaultFetcher | undefined;
	private readonly now: () => number;

	constructor(opts: SessionStoreOptions = {}) {
		this.env = opts.env ?? process.env;
		this.fetcher = opts.fetcher;
		this.now = opts.now ?? Date.now;
		this.secrets = opts.secrets ?? createSecretSink();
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

	noteAuth(admission: Admission, ok: boolean, code?: string): void {
		const scope = this.scopes.get(admission.scopeKey);
		if (scope === undefined) return;
		scope.lastAuth = { ok, at: this.now(), ...(code === undefined ? {} : { code }) };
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
				me: { ...metrics.me },
				credentialResolutions: metrics.credentialResolutions,
				lastAuth: scope.lastAuth,
			};
		});
	}

	/** 已解析的凭证清单（唯一用途：daemon 侧脱敏；永不进入 wire / 日志 / 状态快照）。 */
	knownSecrets(): readonly string[] {
		return this.secrets.all();
	}

	/** 进程收尾：释放全部 client 的计量订阅（引用计数归零才会真的退订 diagnostics）。 */
	disposeAll(): void {
		for (const scope of this.scopes.values()) {
			for (const gen of scope.generations.values()) gen.client.dispose();
			scope.generations.clear();
		}
		this.scopes.clear();
	}

	/** 作用域首建的单飞（并发首次准入共用同一次凭证解析与同一个 client）。 */
	private async createScope(scopeKey: string, requested: AccountDescriptor): Promise<ScopeState> {
		const pending = this.creating.get(scopeKey);
		if (pending !== undefined) return pending;
		const created = (async (): Promise<ScopeState> => {
			const resolved = resolveDescriptor(requested, this.env);
			const first = await this.buildGeneration(resolved, 1);
			const scope: ScopeState = {
				scopeKey,
				counter: 1,
				current: first,
				generations: new Map([[first.generation, first]]),
				refreshing: null,
				mutex: createMutex(),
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
		generation: number
	): Promise<GenerationState> {
		// 🔴 凭证只在**换代**时解析（不轮询 vault）：vault 故障保留病因码（CREDENTIAL_LOCKED 等）。
		const credential = await resolveCredential(resolved.account, this.fetcher);
		this.secrets.add(credential);
		const client = new DirectOneDevClient({ ...resolved.account, token: credential });
		return {
			generation,
			sessionKey: accountSessionKey(resolved.descriptor),
			fingerprint: identityFingerprint(
				resolved.descriptor,
				credentialMaterialFingerprint(resolved.account)
			),
			descriptor: resolved.descriptor,
			client,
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
		const next = await this.buildGeneration(resolved, scope.counter + 1);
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
	}
}
