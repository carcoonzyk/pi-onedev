/**
 * daemon 侧**错误脱敏**必须对每个出站错误生效（pi-onedev#173 轮 4 / P1-1）。
 *
 * 病史（轮 3 的 P1-1）：`createSessionHandlers` 的第三个参数 `redact` **默认恒等**
 * （`(text: string) => text`），而它唯一的消费点 `daemon/runtime.ts` 同时喂两处出站面：
 *   ① `me` 的结果信封（`meFailureEnvelope` → `serializeError(err, redact)`）；
 *   ② 协议服务端的错误帧（`createProtocolServer({redact})` → `uds/wire.ts`）。
 * 两处都**没有**用例：实测把 redact 换成恒等，17 例全绿 ⇒ "把凭证带进 daemon 错误消息"
 * 的任何回归都能静默合入；而默认值本身会让新调用方（W5/W6）静默获得恒等脱敏。
 *
 * 本文件的判据（生产同形：真 daemon 子进程 + 真 UDS + 真 HTTP 上游，只有上游/ vault 是本地替身）：
 *  1. **信封路径**：另一个账号的上游错误里回显了**已登记的短凭证**（3 字符）⇒ 客户端抛出的
 *     消息必须是 `***`，不得含该凭证；且客户端账记了这次上游尝试（信封 vs 错误帧的判别式）。
 *  2. **错误帧路径**：凭证解析失败（vault CLI 的 stderr 回显同一把短凭证）⇒ 帧同样被抹；
 *     客户端账保持 0（错误帧不带账）。
 *  3. 两个 mask 入口（Direct / UDS）对**短**凭证也必须生效（轮 3 的现有用例都只用长 token，
 *     区分不了 `sanitize` 的 8 字符地板与无地板实现）。
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import { readMeEnvelope } from "../src/protocol/me-result.js";
import type { AccountDescriptor } from "../src/protocol/messages.js";
import { OneDevError } from "../src/runtime/error.js";
import { createSessionHandlers } from "../src/sessions/handlers.js";
import { SessionStore } from "../src/sessions/store.js";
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

/** 3 字符凭证：轮 2 的 `sanitize` 有 8 字符地板 ⇒ 它会原样穿过（这不是"长 token 恰好没命中"）。 */
const SHORT = "zq7";
const OTHER = "other-token-0001";

function accountFor(
	configPath: string,
	server: string,
	name: string,
	credential: AccountDescriptor["credential"]
): AccountDescriptor {
	return {
		configPath,
		selection: { kind: "explicit", accountName: name },
		server,
		login: name,
		credential,
	};
}

/**
 * 受控 vault 替身：解析失败时把**它正在处理的材料**回显到 stderr。
 *
 * 真实形态：CLI 在"已解密/已读到值、但后置校验或写回失败"时会把拿到的材料带进 stderr，
 * 而 `vault.ts` 的失败消息是 `vault get "<key>" failed: <stderr 前 120 字符>`——
 * 于是这把凭证就出现在 daemon 的错误消息里。这里注入同一把已登记凭证，判据是"daemon 抹没抹"。
 */
function echoingLockedVault(sandbox: Sandbox, echoed: string): string {
	const bin = path.join(sandbox.dir, `fake-vault-echo-${String(Math.random()).slice(2, 8)}.mjs`);
	writeFileSync(
		bin,
		[
			"#!/usr/bin/env node",
			`process.stderr.write("pi-vault-rust: vault is locked after reading key rotated-key value ${echoed}\\n");`,
			"process.exit(1);",
		].join("\n"),
		{ mode: 0o755 }
	);
	chmodSync(bin, 0o755);
	return bin;
}

describe("daemon 的出站错误脱敏：两个消费点都必须生效（轮 4 / P1-1）", () => {
	it(
		"me 失败信封：别的账号的上游错误回显了已登记短凭证 ⇒ 消息必须是 *** 且不含它",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-me-redact-envelope-");
			BOXES.push(sb);
			const fake = await startFakeOneDev((req) => {
				if (!req.path.endsWith("/users/me")) return { status: 200, body: { id: 1 } };
				if (basicToken(req.authorization) === SHORT) return { status: 200, body: { id: 1 } };
				// 受控上游回显：把**另一个账号**的凭证写进错误正文（Direct 只 mask 自己的凭证）。
				return { status: 500, body: { error: `token ${SHORT} rejected` } };
			});
			writeConfig(
				sb.configPath,
				{ work: { server: fake.base, token: SHORT }, other: { server: fake.base, token: OTHER } },
				"work"
			);
			await ensureDaemonInProcess(sb);
			const work = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb.configPath, fake.base, "work", { kind: "token" }),
			});
			const other = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb.configPath, fake.base, "other", { kind: "token" }),
			});
			try {
				// 先让 daemon 解析出 work 的凭证（SecretSink 现在知道这把 3 字符凭证）。
				await work.me();
				const err = await other.me().then(
					() => null,
					(e: unknown) => e
				);
				expect(err).toBeInstanceOf(OneDevError);
				expect((err as OneDevError).status).toBe(500);
				expect((err as OneDevError).message).toContain("***");
				expect((err as OneDevError).message).not.toContain(SHORT);
				// 判别式：信封路径带账 ⇒ 客户端账记下了这次上游尝试（错误帧路径不会）。
				expect(other.metricsSnapshot().me.upstreamAttempts).toBe(1);
			} finally {
				work.close();
				other.close();
			}
			await fake.close();
		}
	);

	it(
		"me 错误帧：vault stderr 回显同一把短凭证 ⇒ 帧必须被抹，且客户端账仍为 0",
		{ timeout: 40_000 },
		async () => {
			const sb = makeSandbox("w3-me-redact-frame-");
			BOXES.push(sb);
			const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
			writeConfig(
				sb.configPath,
				{
					work: { server: fake.base, token: SHORT },
					locked: { server: fake.base, vaultKey: "rotated-key" },
				},
				"work"
			);
			const bin = echoingLockedVault(sb, SHORT);
			await ensureDaemonInProcess(sb, { extraEnv: { PI_VAULT_BIN: bin } });
			const work = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb.configPath, fake.base, "work", { kind: "token" }),
			});
			const locked = new UdsOneDevClient({
				socketPath: sb.socketPath,
				account: accountFor(sb.configPath, fake.base, "locked", {
					kind: "vaultKey",
					vaultKey: "rotated-key",
				}),
			});
			try {
				await work.me();
				const err = await locked.me().then(
					() => null,
					(e: unknown) => e
				);
				expect(err).toBeInstanceOf(OneDevError);
				expect((err as OneDevError).cause).toMatchObject({
					code: "CREDENTIAL_LOCKED",
					phase: "credential",
				});
				expect((err as OneDevError).message).toContain("***");
				expect((err as OneDevError).message).not.toContain(SHORT);
				// 错误帧不带账：零尝试不会被记成一次尝试（与信封路径的判别式互为反证）。
				expect(locked.metricsSnapshot().me).toEqual({
					upstreamAttempts: 0,
					upstreamOk: 0,
					cacheHits: 0,
				});
			} finally {
				work.close();
				locked.close();
			}
			await fake.close();
		}
	);
});

/**
 * 缺省参数**不得** fail-open（P1-1 ①）。
 *
 * 轮 3 的 `createSessionHandlers(store, facts, redact = (t) => t)` 让默认值就是恒等脱敏：
 * 任何新调用方（W5 的四工具接线、W6 doctor）只要少传第三个参数，就静默获得一个"什么都不抹"
 * 的出站面——而且没有任何测试会红（轮 3 的 P4 探针实测：删掉唯一生产调用点的脱敏，17 例全绿）。
 *
 * 判据打在**同一份事实**上：store 登记过的凭证，出现在 me 失败消息里时必须变成 `***`，
 * 无论调用方传没传 redact。这里不传 ⇒ 走默认值 ⇒ 恒等实现会原样吐出 3 字符凭证。
 */
describe("createSessionHandlers 的缺省脱敏是 fail-closed（P1-1 ①）", () => {
	it("不传 redact ⇒ 已登记凭证仍被抹掉（默认值不能是恒等）", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-me-redact-default-");
		BOXES.push(sb);
		const fake = await startFakeOneDev((req) => {
			if (!req.path.endsWith("/users/me")) return { status: 200, body: { id: 1 } };
			if (basicToken(req.authorization) === SHORT) return { status: 200, body: { id: 1 } };
			return { status: 500, body: { error: `token ${SHORT} rejected` } };
		});
		writeConfig(
			sb.configPath,
			{ work: { server: fake.base, token: SHORT }, other: { server: fake.base, token: OTHER } },
			"work"
		);
		const store = new SessionStore({ env: {} });
		const handlers = createSessionHandlers(store, () => ({ connections: 0, activeRequests: 0 }));
		const signal = new AbortController().signal;
		try {
			// 先准入 work：SessionStore 把它的凭证登记进自己的 SecretSink（与生产同一个登记处）。
			await handlers.me(accountFor(sb.configPath, fake.base, "work", { kind: "token" }), signal);
			const out = await handlers.me(
				accountFor(sb.configPath, fake.base, "other", { kind: "token" }),
				signal
			);
			const envelope = readMeEnvelope(out);
			if (envelope === null) throw new Error("expected a me envelope");
			expect(envelope.error?.message).toContain("***");
			expect(envelope.error?.message).not.toContain(SHORT);
		} finally {
			store.disposeAll();
		}
		await fake.close();
	});
});

describe("两个 mask 入口都没有长度地板（P1-1 ③）", () => {
	it("Direct.mask 吃掉 3 字符凭证（8 字符地板实现会漏）", () => {
		const cli = new DirectOneDevClient({
			name: "u",
			server: "https://www.onedev.test",
			login: "u",
			token: SHORT,
		});
		expect(cli.mask(`x ${SHORT} y`)).toBe("x *** y");
		expect(cli.mask("nothing secret here")).toBe("nothing secret here");
	});

	it("Uds.mask 吃掉 3 字符 vaultKey（客户端不持有 token，唯一能抹的就是它）", () => {
		const cli = new UdsOneDevClient({
			socketPath: path.join("/mnt/tmp", "never-connected.sock"),
			account: accountFor("/mnt/tmp/never.json", "https://www.onedev.test", "u", {
				kind: "vaultKey",
				vaultKey: SHORT,
			}),
		});
		expect(cli.mask(`key ${SHORT}`)).toBe("key ***");
		// 负控：没有 vaultKey（token 账号）时不得无端打码。
		const tokenCli = new UdsOneDevClient({
			socketPath: path.join("/mnt/tmp", "never-connected.sock"),
			account: accountFor("/mnt/tmp/never.json", "https://www.onedev.test", "u", {
				kind: "token",
			}),
		});
		expect(tokenCli.mask(`key ${SHORT}`)).toBe(`key ${SHORT}`);
	});
});
