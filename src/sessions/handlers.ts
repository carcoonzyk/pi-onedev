/**
 * UDS handler：把协议骨架的四类语义接到**真实账号会话**上（pi-onedev#173）。
 *
 * 边界（W3 只做这些）：
 *  - `me`：daemon 是身份缓存的 owner（决议 #167）⇒ 三本账（attempts/ok/cacheHits）由 daemon 记，
 *    随结果信封回给客户端对齐（否则 doctor 在 UDS 路径上读不到真实次数）；
 *  - `request`：受约束方法+路径交给 Direct（同一份路径护栏），401 ⇒ 会话级单刷一次；
 *  - `session.invalidate`：删凭证 + me 缓存 + 代际状态（进行中请求不强取消）；
 *  - `runtime.status`：非秘密运行状态（无 token / 无 vaultKey 值）。
 *
 * 不做：连接池/背压/重试（W4）、四工具切 UDS（W5）、doctor（W6）。
 */
import type { DirectOneDevClient } from "../client.js";
import { serializeError } from "../protocol/errors.js";
import { type MeCallFacts, meEnvelope, meFailureEnvelope } from "../protocol/me-result.js";
import type {
	AccountDescriptor,
	RequestSpec,
	RuntimeStatus,
	ServerFacts,
} from "../protocol/messages.js";
import type { SiteDownloadResult } from "../runtime/contract.js";
import { OneDevError } from "../runtime/error.js";
import type { FailureCause } from "../runtime/failure.js";
import { sanitizeCredential } from "../runtime/http-wire.js";
import type { HandlerResult, ProtocolHandlers } from "../uds/server.js";
import type { SessionStore } from "./store.js";

export interface RuntimeFacts {
	connections: number;
	activeRequests: number;
	extra?: Record<string, unknown>;
}

function isUnauthorized(err: unknown): boolean {
	return err instanceof OneDevError && err.status === 401;
}

/**
 * 结构化病因（code / phase / attempts 一次带走）。
 *
 * 🔴 收对象而不收 code 字符串：doctor 的验收项要求分开呈现"最近错误阶段与尝试次数"
 * （pi-onedev#176），这两件事只存在于 `FailureCause` 里；只留 code 就只能再从文案里猜。
 */
function causeOf(err: unknown): FailureCause | undefined {
	return err instanceof OneDevError ? err.cause : undefined;
}

/** 一次 me 调用的**净事实**（缓存命中 vs 真的打上游，两本不同的账）。 */
function meDelta(before: MeFacts, after: MeFacts): MeCallFacts {
	const attempts = after.upstreamAttempts - before.upstreamAttempts;
	const ok = after.upstreamOk - before.upstreamOk;
	const cacheHits = after.cacheHits - before.cacheHits;
	return { cached: cacheHits > 0 && attempts === 0, attempts, ok, cacheHits };
}

interface MeFacts {
	upstreamAttempts: number;
	upstreamOk: number;
	cacheHits: number;
}

/**
 * 一次 me 调用 + 它自己的记账事实。
 *
 * 🔴 失败也要留下事实（pi-onedev#173 轮 2 / P1-2）：401 分支要在**新代 client** 上重试，
 * 而新代 client 的基线是 0——若只在成功时取增量，被 401 打掉的那次上游尝试就凭空消失，
 * 客户端账与 daemon 账从此互相矛盾。所以这里把"结果"和"记账"分开返回。
 */
type MeAttempt =
	| { ok: true; user: unknown; facts: MeCallFacts }
	| { ok: false; error: unknown; facts: MeCallFacts };

async function attemptMe(client: DirectOneDevClient, signal: AbortSignal): Promise<MeAttempt> {
	const before = client.metricsSnapshot().me;
	try {
		const user: unknown = await client.me(signal);
		return { ok: true, user, facts: meDelta(before, client.metricsSnapshot().me) };
	} catch (error) {
		// 失败的那一次 attempts 同样要记账（401 重试在新代 client 上重新起算基线）。
		return { ok: false, error, facts: meDelta(before, client.metricsSnapshot().me) };
	}
}

/** 同一次 RPC 跨"首发 + 401 单刷重试"的合计事实（这是发给客户端的那本账）。 */
function addFacts(a: MeCallFacts, b: MeCallFacts): MeCallFacts {
	const attempts = a.attempts + b.attempts;
	const ok = a.ok + b.ok;
	const cacheHits = a.cacheHits + b.cacheHits;
	return { cached: cacheHits > 0 && attempts === 0, attempts, ok, cacheHits };
}

export function createSessionHandlers(
	store: SessionStore,
	runtimeFacts: () => RuntimeFacts,
	/**
	 * daemon 的脱敏函数（与 wire 错误帧同一个：凭证只在 daemon 侧解析，也只在 daemon 侧抹）。
	 *
	 * 🔴 缺省值是 **fail-closed**（pi-onedev#173 轮 4 / P1-1）：恒等函数作为默认值等于
	 * "少传一个参数就把凭证原样送上线缆"，而传参是可选的、错误是静默的。默认实现读的正是
	 * store 自己那份登记处（`knownSecrets`）——本函数签名里就有 store，没有理由 fail-open。
	 * 生产调用方（`daemon/runtime.ts`）显式传同一份实现：wire 错误帧与 me 失败信封共用一份判据。
	 */
	redact?: (text: string) => string
): ProtocolHandlers {
	const mask = redact ?? ((text: string): string => sanitizeCredential(text, store.knownSecrets()));
	return {
		async me(account: AccountDescriptor, signal: AbortSignal): Promise<unknown> {
			const admission = await store.admit(account);
			try {
				const first = await attemptMe(admission.client, signal);
				if (first.ok) {
					store.noteAuth(admission, true);
					return meEnvelope(first.user, first.facts);
				}
				if (!isUnauthorized(first.error)) {
					store.noteAuth(admission, false, causeOf(first.error));
					// 🔴 失败也交账（轮 3 / P2-1）：直接 throw 会把 attempts 一起丢掉 ⇒ 客户端账为 0
					// 而 daemon 账为 1，与 Direct（失败也记一次尝试）不同口径。信封里带事实 + 四键错误。
					return meFailureEnvelope(first.facts, serializeError(first.error, mask));
				}
				// 🔴 401 ⇒ 该会话 single-flight 刷新一次，然后**只重试一次**（重试不再刷新）。
				const retry = await store.refresh(admission, (client) => attemptMe(client, signal));
				if (!retry.ok) {
					store.noteAuth(admission, false, causeOf(retry.error));
					// 两段合计（首发 1 次 + 重试 1 次）才是这次 RPC 的真实账。
					return meFailureEnvelope(
						addFacts(first.facts, retry.facts),
						serializeError(retry.error, mask)
					);
				}
				store.noteAuth(admission, true);
				// 两段的账必须合成一本（P1-2）：否则客户端只看到重试那一次。
				return meEnvelope(retry.user, addFacts(first.facts, retry.facts));
			} finally {
				admission.release();
			}
		},

		async request(
			account: AccountDescriptor,
			spec: RequestSpec,
			signal: AbortSignal
		): Promise<HandlerResult> {
			const admission = await store.admit(account);
			const run = async (client: DirectOneDevClient): Promise<HandlerResult> => {
				const result = await client.request(spec.method, spec.path, {
					...(spec.query === undefined ? {} : { query: spec.query }),
					...(spec.body === undefined ? {} : { body: spec.body }),
					...(spec.contentType === undefined ? {} : { contentType: spec.contentType }),
					...(spec.binary === true ? { binary: true } : {}),
					...(spec.statusStream === undefined ? {} : { statusStream: spec.statusStream }),
					signal,
				});
				// 二进制走显式字段（骨架统一 base64 + 限额），不把 ArrayBuffer 塞进 JSON。
				if (result instanceof ArrayBuffer)
					return { binary: new Uint8Array(result), ...(spec.binary === true ? {} : {}) };
				return { body: result };
			};
			try {
				try {
					const out = await run(admission.client);
					store.noteAuth(admission, true);
					return out;
				} catch (err) {
					if (!isUnauthorized(err)) {
						store.noteAuth(admission, false, causeOf(err));
						throw err;
					}
					const out = await store.refresh(admission, run);
					store.noteAuth(admission, true);
					return out;
				}
			} finally {
				admission.release();
			}
		},

		/**
		 * 站点文件落盘下载（pi-onedev#192）：与 request 同一条准入 + 401 单刷路径。
		 *
		 * 为什么不复用 request handler：request 的路径被 /~api 白名单钉住，二进制回传还有
		 * 8 MiB base64 上限；落盘通道两者都不适用。凭证解析、会话代际、401 刷新仍然共用
		 * 同一个 admission —— 否则下载会用另一代的 token（配置换代时的经典错态）。
		 */
		async download(
			account: AccountDescriptor,
			sitePath: string,
			signal: AbortSignal
		): Promise<SiteDownloadResult> {
			const admission = await store.admit(account);
			const run = (client: DirectOneDevClient): Promise<SiteDownloadResult> =>
				client.downloadSitePath(sitePath, { signal });
			try {
				try {
					const out = await run(admission.client);
					store.noteAuth(admission, true);
					return out;
				} catch (err) {
					if (!isUnauthorized(err)) {
						store.noteAuth(admission, false, causeOf(err));
						throw err;
					}
					const out = await store.refresh(admission, run);
					store.noteAuth(admission, true);
					return out;
				}
			} finally {
				admission.release();
			}
		},

		// 直通（不包 async）：语义就是 store 的那一次调用，多一层 async 只会掩盖 rejection 路径。
		invalidate: (account: AccountDescriptor) => store.invalidate(account),

		async status(facts: ServerFacts): Promise<RuntimeStatus> {
			return {
				...facts,
				detail: {
					sessions: store.snapshot(),
					runtime: runtimeFacts(),
				},
			};
		},
	};
}
