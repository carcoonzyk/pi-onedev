/**
 * 401 单刷 与 vault 故障病因（pi-onedev#173；决议 #167 §3）。
 *
 * 判据：**上游看到几次 Authorization、vault 被调用几次**。
 *  - 401 ⇒ 该会话 single-flight 刷新**一次**（重新取密钥 + 新代际）→ 重试**一次** → 成功；
 *  - 连续 401 ⇒ 直接报错，**不得刷第二次**（不是循环）；
 *  - 其他账号/服务端不受影响（A 的 401 不触发 B 的刷新）；
 *  - vault locked ⇒ cause.code CREDENTIAL_LOCKED + phase credential（零上游请求）。
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	basicToken,
	cleanupSandbox,
	ensureDaemonInProcess,
	fakeVault,
	lockedVault,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";

const BOXES: Sandbox[] = [];
afterEach(() => {
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
});

function vaultAccount(
	sb: Sandbox,
	server: string,
	vaultKey: string,
	name = "work"
): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: name },
		server,
		login: name,
		credential: { kind: "vaultKey", vaultKey },
	};
}

describe("401 ⇒ 该会话 single-flight 刷新一次（#167 §3）", () => {
	it(
		"先 401 后 200：vault 恰好被调用 2 次，上游先见旧 token 再见新 token",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-auth-401-");
			BOXES.push(sb);
			const oldToken = "old-token-000000000000";
			const newToken = "new-token-000000000000";
			const fake = await startFakeOneDev((req) =>
				basicToken(req.authorization) === oldToken
					? { status: 401, body: { error: "unauthorized" } }
					: { status: 200, body: { id: 1 } }
			);
			writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "work-key" } }, "work");
			const vault = fakeVault(sb, [oldToken, newToken]);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: vault.bin } });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: vaultAccount(sb, fake.base, "work-key"),
			});
			try {
				await expect(cli.get("/issues")).resolves.toMatchObject({ id: 1 });
				expect(fake.requests.map((r) => basicToken(r.authorization))).toEqual([oldToken, newToken]);
				expect(vault.calls()).toBe(2);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);

	it("连续 401 ⇒ 报错且**不刷第二次**（vault 仍只被调用 2 次）", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-auth-401x2-");
		BOXES.push(sb);
		const fake = await startFakeOneDev(() => ({ status: 401, body: { error: "unauthorized" } }));
		writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "work-key" } }, "work");
		const vault = fakeVault(sb, [
			"tok-one-0000000000000",
			"tok-two-0000000000000",
			"tok-three-000000000",
		]);
		await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: vault.bin } });
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: vaultAccount(sb, fake.base, "work-key"),
		});
		try {
			await expect(cli.get("/issues")).rejects.toMatchObject({ status: 401 });
			expect(vault.calls()).toBe(2);
			expect(fake.requests).toHaveLength(2);
		} finally {
			cli.close();
		}
		await fake.close();
	});

	it("A 的 401 不触发 B 的刷新（其他账号不受影响）", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-auth-isolation-");
		BOXES.push(sb);
		const badToken = "bad-token-aaaaaaaaaaaa";
		const goodToken = "good-token-bbbbbbbbbb";
		const fake = await startFakeOneDev((req) =>
			basicToken(req.authorization) === badToken
				? { status: 401, body: { error: "unauthorized" } }
				: { status: 200, body: { id: 2 } }
		);
		writeConfig(
			sb.configPath,
			{
				work: { server: fake.base, vaultKey: "key-a" },
				other: { server: fake.base, vaultKey: "key-b" },
			},
			"work"
		);
		// 同一个假 vault 依次返回：A 的 token、A 刷新后的 token、B 的 token。
		const vault = fakeVault(sb, [badToken, badToken, goodToken]);
		await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: vault.bin } });
		const cliA = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: vaultAccount(sb, fake.base, "key-a"),
		});
		const cliB = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: vaultAccount(sb, fake.base, "key-b", "other"),
		});
		try {
			await expect(cliA.get("/issues")).rejects.toMatchObject({ status: 401 });
			const callsAfterA = vault.calls();
			expect(callsAfterA).toBe(2); // A 的首次解析 + 一次刷新，仅此而已
			await expect(cliB.get("/issues")).resolves.toMatchObject({ id: 2 });
			expect(vault.calls()).toBe(callsAfterA + 1); // B 只解析自己的凭证，没有因 A 的 401 刷新
			const bTokens = fake.requests.filter((r) => basicToken(r.authorization) === goodToken);
			expect(bTokens).toHaveLength(1);
		} finally {
			cliA.close();
			cliB.close();
		}
		await fake.close();
	});
});

describe("me 的 401 单刷：三本账不丢账（#173 验收项 / 轮 2 P1-2）", () => {
	it(
		"me 先 401 后 200 ⇒ 客户端与 daemon 快照均 { attempts:2, ok:1, cacheHits:0 }",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-auth-me401-");
			BOXES.push(sb);
			const oldToken = `${"m".repeat(31)}a`;
			const newToken = `${"m".repeat(31)}b`;
			const fake = await startFakeOneDev((req) =>
				basicToken(req.authorization) === oldToken
					? { status: 401, body: { error: "unauthorized" } }
					: { status: 200, body: { id: 7, name: "work" } }
			);
			writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "work-key" } }, "work");
			const vault = fakeVault(sb, [oldToken, newToken]);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: vault.bin } });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: vaultAccount(sb, fake.base, "work-key"),
			});
			try {
				await expect(cli.me()).resolves.toMatchObject({ id: 7 });
				// 上游确实被打了两次（首发 401 + 单刷重试），两本账必须以同一个数收尾。
				expect(fake.requests.filter((r) => r.path.endsWith("/users/me"))).toHaveLength(2);
				const clientLedger = cli.metricsSnapshot().me;
				expect(clientLedger).toEqual({ upstreamAttempts: 2, upstreamOk: 1, cacheHits: 0 });
				const status = await cli.runtimeStatus();
				const sessions = (status.detail as { sessions: Array<{ me: unknown }> }).sessions;
				expect(sessions[0]?.me).toEqual(clientLedger);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("vault 故障：保留具体病因（#167 §3）", () => {
	it(
		"vault locked ⇒ cause.code=CREDENTIAL_LOCKED、phase=credential、零上游请求",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-auth-locked-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "locked-key" } }, "work");
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: lockedVault(sb) } });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: vaultAccount(sb, fake.base, "locked-key"),
			});
			try {
				let caught: unknown;
				try {
					await cli.get("/issues");
				} catch (err) {
					caught = err;
				}
				const cause = (caught as { cause?: { code?: string; phase?: string; attempts?: number } })
					.cause;
				expect(cause?.code).toBe("CREDENTIAL_LOCKED");
				expect(cause?.phase).toBe("credential");
				expect(cause?.attempts).toBe(0);
				expect(fake.requests).toHaveLength(0);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});
