/**
 * env 账号的环境身份（pi-onedev#173 轮 2 / P1-1；决议 #167 §1）。
 *
 * 决议原文：「env 会话指纹包含相关环境变量，**不能用 daemon 启动者环境覆盖后来 Pi 会话**」。
 *
 * 反例（轮 1 实测）：Pi 侧只发 kind="env" 的非秘密描述，daemon 用**自己启动时**的
 * PI_ONEDEV_TOKEN 解析 ⇒ 后到的 Pi 会话静默拿到了启动者的 token / server，零告警。
 *
 * 判据（三条，全部是真实 daemon + 真实上游）：
 *  1. 材料指纹不匹配 ⇒ DAEMON_ENV_MISMATCH、**零上游请求**（fail-closed，不猜）；
 *  2. 描述里没有材料指纹（无法证明同源）⇒ 同样 fail-closed（最小修法：不可证明即拒绝）；
 *  3. 材料指纹相同 ⇒ 正常工作，且上游看到的就是 daemon 自己 env 里的那把 token。
 */
import { afterEach, describe, expect, it } from "vitest";
import { resolveAccount } from "../src/config.js";
import { describeAccount } from "../src/protocol/account.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	type Sandbox,
	basicToken,
	cleanupSandbox,
	ensureDaemonInProcess,
	makeSandbox,
	startFakeOneDev,
	writeConfig,
} from "./support/daemon-harness.js";

const BOXES: Sandbox[] = [];
afterEach(() => {
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
});

const DAEMON_TOKEN = "d".repeat(32);
const OTHER_TOKEN = "e".repeat(32);

/** 生产同形的描述构造：resolveAccount("env") → describeAccount（W5 的真实调用点也走这两步）。 */
function envDescriptor(sandbox: Sandbox, server: string, token: string): AccountDescriptor {
	const env = { PI_ONEDEV_TOKEN: token, PI_ONEDEV_SERVER: server };
	const account = resolveAccount("env", { configPath: sandbox.configPath, env });
	return describeAccount(account, {
		configPath: sandbox.configPath,
		selection: { kind: "env" },
	});
}

function withoutMaterial(descriptor: AccountDescriptor): AccountDescriptor {
	const { envMaterial: _dropped, ...rest } = descriptor;
	return rest;
}

function envSandbox(prefix: string, server: string): Sandbox {
	const sb = makeSandbox(prefix);
	BOXES.push(sb);
	writeConfig(sb.configPath, { work: { server, token: DAEMON_TOKEN } }, "work");
	return sb;
}

describe("env 账号：daemon 不得用启动者环境替换后来会话（#167 §1）", () => {
	it(
		"材料指纹指向另一把 token ⇒ DAEMON_ENV_MISMATCH 且零上游请求",
		{ timeout: 40_000 },
		async () => {
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1, name: "env" } }));
			const sb = envSandbox("w3-env-mismatch-", fake.base);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_ONEDEV_TOKEN: DAEMON_TOKEN } });

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: envDescriptor(sb, fake.base, OTHER_TOKEN),
			});
			try {
				await expect(cli.me()).rejects.toMatchObject({
					cause: { code: "DAEMON_ENV_MISMATCH", phase: "config", attempts: 0 },
				});
				// fail-closed：一次上游请求都没有发生（不是"用了错 token 再报 401"）。
				expect(fake.requests).toHaveLength(0);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);

	it(
		"描述里没有材料指纹（无法证明同源）⇒ 同样 fail-closed、零上游请求",
		{ timeout: 40_000 },
		async () => {
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1, name: "env" } }));
			const sb = envSandbox("w3-env-unprovable-", fake.base);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_ONEDEV_TOKEN: DAEMON_TOKEN } });

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: withoutMaterial(envDescriptor(sb, fake.base, DAEMON_TOKEN)),
			});
			try {
				await expect(cli.get("/issues")).rejects.toMatchObject({
					cause: { code: "DAEMON_ENV_MISMATCH" },
				});
				expect(fake.requests).toHaveLength(0);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);

	it(
		"材料指纹相同 ⇒ 正常工作，上游看到 daemon env 里的那把 token",
		{ timeout: 40_000 },
		async () => {
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1, name: "env" } }));
			const sb = envSandbox("w3-env-match-", fake.base);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_ONEDEV_TOKEN: DAEMON_TOKEN } });

			const cli = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: envDescriptor(sb, fake.base, DAEMON_TOKEN),
			});
			try {
				await expect(cli.get("/issues")).resolves.toMatchObject({ id: 1 });
				expect(fake.requests.map((r) => basicToken(r.authorization))).toEqual([DAEMON_TOKEN]);
				const status = await cli.runtimeStatus();
				const sessions = (status.detail as { sessions: Array<Record<string, unknown>> }).sessions;
				expect(sessions).toHaveLength(1);
				expect(sessions[0]?.generation).toBe(1);
			} finally {
				cli.close();
			}
			await fake.close();
		}
	);
});
