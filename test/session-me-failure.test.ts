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

function vaultAccountFor(sb: Sandbox, server: string, vaultKey: string): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server,
		login: "work",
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
		"凭证前置失败（vault locked）⇒ 两边都是 0/0/0：零尝试不得被记成一次尝试",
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
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});
