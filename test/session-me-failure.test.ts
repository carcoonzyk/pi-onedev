/**
 * `me` 的**失败路径**也必须记账，且客户端与 daemon 两边同口径（pi-onedev#173 轮 3 / P2-1）。
 *
 * 病史（轮 2 的 P2-1）：`handlers.ts` 的 `me` 在非 401 失败时直接 `throw`，事实（attempts/ok/
 * cacheHits）留在 daemon 里出不了门 ⇒ 客户端 `metricsSnapshot().me` 恒为 0/0/0，而 daemon 账是
 * 1/0/0（或 401 刷新后的 2/0/0）。Direct 的 `me()` 是在 await **之前** `recordMeAttempt()` 的
 * （失败也记"打过"），于是 UDS 与 Direct 在失败路径上口径不同——而这三本账正是 doctor 在 UDS
 * 路径上唯一的仪器（#173 验收项）。
 *
 * 修法：`me` 的结果信封扩展成"成功带 user / 失败带 error"，**事实永远在信封里**；客户端先入账
 * 再把 error 重建成 OneDevError 抛出（调用方看到的仍是一次 throw，不是返回错误对象）。
 *
 * 判据是**两本账的数值**与**上游被真的打了几次**，不是"抛了个错"。
 */
import { afterEach, describe, expect, it } from "vitest";
import { readMeEnvelope } from "../src/protocol/me-result.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { OneDevError } from "../src/runtime/error.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	cleanupSandbox,
	ensureDaemonInProcess,
	lockedVault,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";

const BOXES: Sandbox[] = [];
afterEach(() => {
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
});

const TOKEN = "tok-me-failure-000000000001";

function accountFor(sb: Sandbox, server: string): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server,
		login: "work",
		credential: { kind: "token" },
	};
}

function vaultAccountFor(
	sb: Sandbox,
	server: string,
	vaultKey: string,
	accountName = "work"
): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName },
		server,
		login: accountName,
		credential: { kind: "vaultKey", vaultKey },
	};
}

/** 两本账：客户端进程里的 me 桶 + daemon 经 runtime.status 报出来的 me 桶。 */
async function bothLedgers(cli: UdsOneDevClient): Promise<{
	client: Record<string, number>;
	daemon: Record<string, number>;
}> {
	const status = await cli.runtimeStatus();
	const sessions = (status.detail as { sessions: Array<{ me: Record<string, number> }> }).sessions;
	const daemon = sessions[0]?.me;
	if (daemon === undefined) throw new Error("daemon reported no session");
	return { client: { ...cli.metricsSnapshot().me }, daemon: { ...daemon } };
}

function meHits(fake: { requests: Array<{ path: string }> }): number {
	return fake.requests.filter((r) => r.path.endsWith("/users/me")).length;
}

describe("me 失败信封的结构收窄（轮 4 / W-2）", () => {
	it("error.code 只认自有病因码：原型链键必须塌成 UNKNOWN（不是 toString）", () => {
		const envelope = readMeEnvelope({
			user: null,
			me: { cached: false, attempts: 1, ok: 0, cacheHits: 0 },
			error: { code: "toString", message: "boom" },
		});
		expect(envelope?.error?.code).toBe("UNKNOWN");
		// 负控：自有病因码原样保留（不是把所有码都塌成 UNKNOWN）。
		const ok = readMeEnvelope({
			user: null,
			me: { cached: false, attempts: 1, ok: 0, cacheHits: 0 },
			error: { code: "CREDENTIAL_LOCKED", message: "boom" },
		});
		expect(ok?.error?.code).toBe("CREDENTIAL_LOCKED");
	});
});

describe("凭证前置失败不得在 daemon 侧留下半建会话（轮 4 / P2-3）", () => {
	it(
		"失败账号不在册、成功账号在册（双向 census：空集也必须能区分读不到）",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-me-fail-census-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{
					work: { server: fake.base, token: TOKEN },
					locked: { server: fake.base, vaultKey: "work-key" },
				},
				"work"
			);
			const bin = lockedVault(sb);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: bin } });
			// 两个**不同**的具名账号（夹具的 accountFor 默认都指向 "work"，这里必须显式区分）。
			const work = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: {
					configPath: sb.configPath,
					selection: { kind: "explicit", accountName: "work" },
					server: fake.base,
					login: "work",
					credential: { kind: "token" },
				},
			});
			const locked = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: vaultAccountFor(sb, fake.base, "work-key", "locked"),
			});
			try {
				await work.me();
				const err = await locked.me().then(
					() => null,
					(e: unknown) => e
				);
				// 🔴 判据顺序是刻意的：先打**机制**（半建会话），再打错误形状。反过来的话，
				// "凭证失败被咽成空 token" 这类回归会先在错误码断言上红，机制本身逃过判据。
				const status = await locked.runtimeStatus();
				const logins = (status.detail as { sessions: Array<{ login: string }> }).sessions.map(
					(s) => s.login
				);
				// 双向：失败账号**没有**留下半建会话（零账 = 没有可记账的对象），而成功账号**必须**在册
				// ——后半句是防空集恒真：读不到会话时这条断言同样会红。
				expect(logins).toEqual(["work"]);
				expect(err).toBeInstanceOf(OneDevError);
				expect((err as OneDevError).cause).toMatchObject({ code: "CREDENTIAL_LOCKED" });
			} finally {
				work.close();
				locked.close();
			}
			await fake.close();
		}
	);
});

describe("me 失败路径的账：客户端与 daemon 同口径（轮 3 / P2-1）", () => {
	it("401 ⇒ 刷新后重试又 500：两边都是 2/0/0，且只打了 2 次上游", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-me-fail-401-500-");
		BOXES.push(sb);
		let hits = 0;
		const fake = await startFakeOneDev((req) => {
			if (!req.path.endsWith("/users/me")) return { status: 200, body: { id: 1 } };
			hits += 1;
			return hits === 1
				? { status: 401, body: { error: "unauthorized" } }
				: { status: 500, body: { error: "boom" } };
		});
		writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN } }, "work");
		await ensureDaemonInProcess(sb);
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: accountFor(sb, fake.base),
		});
		try {
			const err = await cli.me().then(
				() => null,
				(e: unknown) => e
			);
			expect(err).toBeInstanceOf(OneDevError);
			// 抛出去的仍是**重试那一次**的真实错误（status 500），不是"账目信封"。
			expect((err as OneDevError).status).toBe(500);
			expect(meHits(fake)).toBe(2);

			const ledgers = await bothLedgers(cli);
			expect(ledgers.daemon).toEqual({
				upstreamAttempts: 2,
				upstreamOk: 0,
				cacheHits: 0,
			});
			expect(ledgers.client).toEqual(ledgers.daemon);
		} finally {
			cli.close();
		}
		await fake.close();
	});

	it("首发就 500：两边都是 1/0/0（不刷新、不重试）", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-me-fail-500-");
		BOXES.push(sb);
		const fake = await startFakeOneDev(() => ({ status: 500, body: { error: "boom" } }));
		writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN } }, "work");
		await ensureDaemonInProcess(sb);
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: accountFor(sb, fake.base),
		});
		try {
			await expect(cli.me()).rejects.toMatchObject({ status: 500 });
			expect(meHits(fake)).toBe(1);
			const ledgers = await bothLedgers(cli);
			expect(ledgers.daemon).toEqual({ upstreamAttempts: 1, upstreamOk: 0, cacheHits: 0 });
			expect(ledgers.client).toEqual(ledgers.daemon);
		} finally {
			cli.close();
		}
		await fake.close();
	});

	it(
		"凭证前置失败（vault locked）⇒ 两边都是零账：daemon 不建会话，客户端不凭空记账",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-me-fail-locked-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "work-key" } }, "work");
			const bin = lockedVault(sb);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: bin } });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: vaultAccountFor(sb, fake.base, "work-key"),
			});
			try {
				const err = await cli.me().then(
					() => null,
					(e: unknown) => e
				);
				expect(err).toBeInstanceOf(OneDevError);
				expect((err as OneDevError).cause).toMatchObject({
					code: "CREDENTIAL_LOCKED",
					phase: "credential",
					attempts: 0,
				});
				expect(meHits(fake)).toBe(0);
				// 零尝试：客户端不得因为"这次 me 失败了"就凭空记一笔（那会把 doctor 的仪器打歪）。
				expect(cli.metricsSnapshot().me).toEqual({
					upstreamAttempts: 0,
					upstreamOk: 0,
					cacheHits: 0,
				});
				// daemon 侧的对账在下一条用例（双向 census：失败账号不建会话、成功账号必须在册）。
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});
