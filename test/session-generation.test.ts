import { writeFileSync } from "node:fs";
/**
 * 账号会话代际（pi-onedev#173；决议 #167 §1/§2/§4）。
 *
 * 判据是**上游真的收到了哪把 Authorization**：
 *  - 同尺寸同 mtime 只改内容 ⇒ 新请求换代（换代不靠 mtime/尺寸）；
 *  - 在途请求绑定开始时的代际，绝不中途换 Authorization；
 *  - 配置损坏 ⇒ 新请求响亮报错，旧缓存不掩盖；
 *  - me 的三本账在 UDS 路径上可观测，且与 Direct 逐字段一致（#173 验收项）；
 *  - 显式失效 = 删凭证 + 清 me 缓存 + 换代，进行中请求不强取消。
 */
import { afterEach, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	basicToken,
	cleanupSandbox,
	ensureDaemonInProcess,
	fakeVault,
	makeSandbox,
	rewriteConfigSameStat,
	startFakeOneDev,
	waitFor,
	writeConfig,
} from "./support/daemon-harness.js";

const BOXES: Sandbox[] = [];
afterEach(() => {
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
});

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

function accountFor(sb: Sandbox, server: string): AccountDescriptor {
	return {
		configPath: sb.configPath,
		selection: { kind: "explicit", accountName: "work" },
		server,
		login: "work",
		credential: { kind: "token" },
	};
}

function configText(server: string, token: string): string {
	return JSON.stringify({ defaultAccount: "work", accounts: { work: { server, token } } });
}

describe("配置换代：内容变化即新代（不靠 mtime/尺寸）", () => {
	it(
		"同尺寸同 mtime 改 token ⇒ 新请求用新 Authorization；在途请求仍用原代",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-gen-swap-");
			BOXES.push(sb);
			const fake = await startFakeOneDev((req) =>
				req.path.endsWith("/slow")
					? { status: 200, body: { id: 2 }, delayMs: 900 }
					: { status: 200, body: { id: 1 } }
			);
			writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN_A } }, "work");
			await ensureDaemonInProcess(sb);
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				await cli.get("/issues");
				const slow = cli.get("/slow");
				await waitFor(
					() => fake.requests.some((r) => r.path.endsWith("/slow")),
					8000,
					"slow request in flight"
				);
				// 只改内容（同长度 ⇒ 同尺寸），并把 mtime 拨回去。
				rewriteConfigSameStat(sb.configPath, configText(fake.base, TOKEN_B));
				await cli.get("/issues");
				await slow;
				const seen = fake.requests.map((r) => ({
					path: r.path,
					token: basicToken(r.authorization),
				}));
				expect(seen.find((r) => r.path.endsWith("/slow"))?.token).toBe(TOKEN_A);
				expect(seen.filter((r) => r.path.endsWith("/issues")).map((r) => r.token)).toEqual([
					TOKEN_A,
					TOKEN_B,
				]);
				const status = await cli.runtimeStatus();
				const sessions = (status.detail as { sessions: Array<Record<string, unknown>> }).sessions;
				expect(sessions).toHaveLength(1);
				expect(sessions[0]?.generation).toBe(2);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);

	it(
		"配置损坏 ⇒ 新请求 CONFIG_INVALID，旧缓存不掩盖；修好后恢复",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-gen-broken-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN_A } }, "work");
			await ensureDaemonInProcess(sb);
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				await expect(cli.get("/issues")).resolves.toMatchObject({ id: 1 });
				writeFileSync(sb.configPath, "{ this is not json", { mode: 0o600 });
				await expect(cli.get("/issues")).rejects.toMatchObject({
					cause: { code: "CONFIG_INVALID" },
				});
				// 只发过 1 次上游请求：损坏的配置没有回落到旧代继续服务。
				expect(fake.requests).toHaveLength(1);
				writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN_A } }, "work");
				await expect(cli.get("/issues")).resolves.toMatchObject({ id: 1 });
				expect(fake.requests).toHaveLength(2);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("并发准入：同一次配置变化只换一代（#173 轮 2 / P2-4）", () => {
	it(
		"两个并发请求撞上同一次配置变化 ⇒ 凭证只多取一次、代际只 +1",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-gen-race-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(sb.configPath, { work: { server: fake.base, vaultKey: "key-a" } }, "work");
			// 凭证解析故意慢 250ms：两次准入必须真的在窗口里重叠（不靠调度碰运气）。
			const vault = fakeVault(sb, [TOKEN_A, TOKEN_B], { delayMs: 250 });
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: vault.bin } });
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: {
					configPath: sb.configPath,
					selection: { kind: "explicit", accountName: "work" },
					server: fake.base,
					login: "work",
					credential: { kind: "vaultKey", vaultKey: "key-a" },
				},
			});
			try {
				await cli.get("/warm");
				const callsAfterWarm = vault.calls();
				expect(callsAfterWarm).toBe(1);
				// 同尺寸同 mtime 只改内容（key-a → key-b）：换代不靠 mtime，且两次准入读到的是同一份新配置。
				rewriteConfigSameStat(
					sb.configPath,
					JSON.stringify({
						defaultAccount: "work",
						accounts: { work: { server: fake.base, vaultKey: "key-b" } },
					})
				);
				const [one, two] = await Promise.all([cli.get("/one"), cli.get("/two")]);
				expect(one).toMatchObject({ id: 1 });
				expect(two).toMatchObject({ id: 1 });
				// 只多取一次密钥：并发准入不得各自建一代（否则 vault 会被多打一次）。
				expect(vault.calls() - callsAfterWarm).toBe(1);
				const status = await cli.runtimeStatus();
				const sessions = (status.detail as { sessions: Array<Record<string, unknown>> }).sessions;
				expect(sessions).toHaveLength(1);
				expect(sessions[0]?.generation).toBe(2);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("me 的三本账：UDS 与 Direct 逐字段一致（#173 验收项）", () => {
	it(
		"两次 me() ⇒ attempts/ok/cacheHits = 1/1/1，客户端与 daemon 状态两边同数",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-gen-me-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "work" } }));
			writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN_A } }, "work");

			// 用**不同账号名**起 Direct：计量桶是进程级 server|account 键（W1 事实），
			// 同名会与下面的 UDS 客户端共用一份账，于是"两边同数"变成同义反复。
			const direct = new DirectOneDevClient({
				name: "direct-probe",
				server: fake.base,
				token: TOKEN_A,
			});
			const directMe = { ...direct.metricsSnapshot().me };
			await direct.me();
			await direct.me();
			const directAfter = { ...direct.metricsSnapshot().me };
			direct.dispose();
			expect(directAfter).toEqual({ upstreamAttempts: 1, upstreamOk: 1, cacheHits: 1 });
			expect(directMe).toEqual({ upstreamAttempts: 0, upstreamOk: 0, cacheHits: 0 });

			await ensureDaemonInProcess(sb);
			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb, fake.base),
			});
			try {
				expect(cli.metricsSnapshot().me).toEqual({
					upstreamAttempts: 0,
					upstreamOk: 0,
					cacheHits: 0,
				});
				expect(await cli.me()).toMatchObject({ id: 7 });
				expect(await cli.me()).toMatchObject({ id: 7 });
				// 客户端三本账 = Direct 的三本账（同一个口径：daemon 记账、客户端对齐）。
				expect(cli.metricsSnapshot().me).toEqual(directAfter);
				const status = await cli.runtimeStatus();
				const sessions = (status.detail as { sessions: Array<{ me: unknown }> }).sessions;
				expect(sessions[0]?.me).toEqual(directAfter);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});

describe("显式失效：删凭证 + me 缓存 + 代际；进行中请求不强取消（#167 §4）", () => {
	it("invalidate 后换代、me 重新打上游；在途慢请求正常完成", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-gen-invalidate-");
		BOXES.push(sb);
		const fake = await startFakeOneDev((req) =>
			req.path.endsWith("/slow")
				? { status: 200, body: { id: 9 }, delayMs: 800 }
				: { status: 200, body: { id: 7 } }
		);
		writeConfig(sb.configPath, { work: { server: fake.base, token: TOKEN_A } }, "work");
		await ensureDaemonInProcess(sb);
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: accountFor(sb, fake.base),
		});
		try {
			await cli.me();
			const slow = cli.get("/slow");
			await waitFor(
				() => fake.requests.some((r) => r.path.endsWith("/slow")),
				8000,
				"slow in flight"
			);
			const invalidated = (await cli.invalidateSession()) as {
				invalidated: boolean;
				generation: number;
			};
			expect(invalidated).toMatchObject({ invalidated: true, generation: 2 });
			await expect(slow).resolves.toMatchObject({ id: 9 });
			await cli.me();
			expect(cli.metricsSnapshot().me).toEqual({
				upstreamAttempts: 2,
				upstreamOk: 2,
				cacheHits: 0,
			});
			const status = await cli.runtimeStatus();
			const sessions = (status.detail as { sessions: Array<Record<string, unknown>> }).sessions;
			expect(sessions[0]?.generation).toBe(2);
		} finally {
			cli.close();
		}
		await fake.close();
	});
});
