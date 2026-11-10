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
import { type MeCallFacts, meEnvelope } from "../protocol/me-result.js";
import type {
	AccountDescriptor,
	RequestSpec,
	RuntimeStatus,
	ServerFacts,
} from "../protocol/messages.js";
import { OneDevError } from "../runtime/error.js";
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

function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

/** 一次 me 调用 + 它自己的记账事实（缓存命中 vs 真的打上游，两本不同的账）。 */
async function attemptMe(
	client: DirectOneDevClient,
	signal: AbortSignal
): Promise<{ user: unknown; facts: MeCallFacts }> {
	const before = client.metricsSnapshot().me;
	const user: unknown = await client.me(signal);
	const after = client.metricsSnapshot().me;
	const attempts = after.upstreamAttempts - before.upstreamAttempts;
	const ok = after.upstreamOk - before.upstreamOk;
	const cacheHits = after.cacheHits - before.cacheHits;
	return { user, facts: { cached: cacheHits > 0 && attempts === 0, attempts, ok, cacheHits } };
}

export function createSessionHandlers(
	store: SessionStore,
	runtimeFacts: () => RuntimeFacts
): ProtocolHandlers {
	return {
		async me(account: AccountDescriptor, signal: AbortSignal): Promise<unknown> {
			const admission = await store.admit(account);
			try {
				let result: { user: unknown; facts: MeCallFacts };
				try {
					result = await attemptMe(admission.client, signal);
				} catch (err) {
					if (!isUnauthorized(err)) {
						store.noteAuth(admission, false, causeCode(err));
						throw err;
					}
					// 🔴 401 ⇒ 该会话 single-flight 刷新一次，然后**只重试一次**。
					result = await store.refresh(admission, (client) => attemptMe(client, signal));
				}
				store.noteAuth(admission, true);
				return meEnvelope(result.user, result.facts);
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
						store.noteAuth(admission, false, causeCode(err));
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

		async invalidate(account: AccountDescriptor): Promise<unknown> {
			return store.invalidate(account);
		},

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
