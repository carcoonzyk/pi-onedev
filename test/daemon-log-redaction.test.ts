/**
 * daemon 诊断日志**不得**写出凭证（pi-onedev#173 轮 2 / P2-2）。
 *
 * 病史：轮 1 的"日志 0 处泄漏"只是人工 grep —— `log.ts` 的默认 mask 是恒等函数，
 * `main.ts` 的 `daemon-fatal` 又把 `err.message` 原样落盘。没有人看这条不变量，
 * 于是"哪天有人把一个带凭证的错误消息塞进 log()"不会有任何测试变红。
 *
 * 判据分两层：
 *  ① **强制泄漏形态**（行为红）：让 daemon 启动失败，且失败消息里**必然**含凭证
 *     （把 token 放进 PI_ONEDEV_RUNTIME_DIR 路径）⇒ 盘上的 JSONL 必须是脱敏后的；
 *  ② **正常会话**（回归守卫）：真实 daemon 跑完整生命周期后，日志里没有任何 token /
 *     "Basic " / Authorization 片段。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDiagnosticLogger } from "../src/daemon/log.js";
import { sanitize, sanitizeCredential } from "../src/runtime/http-wire.js";
import { UdsOneDevClient } from "../src/uds/client.js";
import {
	DAEMON_ENTRY,
	type Sandbox,
	cleanupSandbox,
	daemonPid,
	ensureDaemonInProcess,
	makeSandbox,
	socketExists,
	startFakeOneDev,
	waitFor,
	waitForExit,
	writeConfig,
} from "./support/daemon-harness.js";

const BOXES: Sandbox[] = [];
const EXTRA: string[] = [];
afterEach(() => {
	for (const box of BOXES.splice(0)) cleanupSandbox(box);
	for (const dir of EXTRA.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 只可能来自凭证的形态：token 原文、Basic 头、Authorization 字段名。 */
function leaks(text: string, token: string): string[] {
	const found: string[] = [];
	if (text.includes(token)) found.push("token");
	if (/basic\s/i.test(text)) found.push("basic");
	if (/authorization/i.test(text)) found.push("authorization");
	return found;
}

describe("logger 的凭证提供者是**现取**的（P2-2 机制层）", () => {
	it("生命周期中新解析出的密钥立即生效（不是启动时的一次性快照）", () => {
		const dir = mkdtempSync("/mnt/tmp/w3-log-unit-");
		EXTRA.push(dir);
		const file = path.join(dir, "daemon.jsonl");
		const live: string[] = [];
		const log = createDiagnosticLogger({ filePath: file, secrets: () => live });
		log("startup", { message: "nothing secret yet" });
		live.push("late-resolved-token-0001");
		log("later", { message: "boom late-resolved-token-0001 tail" });
		const lines = readFileSync(file, "utf8").trim().split("\n");
		expect(lines[1]).not.toContain("late-resolved-token-0001");
		expect(lines[1]).toContain("***");
		// 负控：还没有密钥时不得无端打码（否则"含 ***"就成了恒真断言）。
		expect(lines[0]).not.toContain("***");
	});
});

describe("sanitize 的 8 字符地板只适用于通用文本，不适用于已登记凭证（轮 3 / W-2）", () => {
	it("短凭证（<8 字符）必须遮蔽；通用文本仍保留地板（负控：不是无脑替换）", () => {
		// 通用文本：短串不替换（否则 "ab" 会把 "absolute" 打成 "***solute"）。
		expect(sanitize("absolute path ab", ["ab"])).toBe("absolute path ab");
		// 已登记凭证：没有地板——4 字符的 token 也是凭证，漏脱敏就是泄漏。
		expect(sanitizeCredential("token=ab path=/x", ["ab"])).toBe("token=*** path=/x");
		// 空串永不参与替换（它是"没有凭证"的表示，不是凭证）。
		expect(sanitizeCredential("plain text", [""])).toBe("plain text");
		// 🔴 轮 4 / W-3：边界是 `length >= 1`（1 个字符的 token 仍是凭证），不是 `> 1`。
		// 现有用例最短只到 2 字符 ⇒ 把地板改成 `> 1` 也曾全绿（这一行是那条边界的唯一判据）。
		expect(sanitizeCredential("q and q", ["q"])).toBe("*** and ***");
	});

	it("logger 用短凭证也脱敏（凭证提供者走的是同一条判据）", () => {
		const dir = mkdtempSync("/mnt/tmp/w3-log-short-");
		EXTRA.push(dir);
		const file = path.join(dir, "short.jsonl");
		const log = createDiagnosticLogger({ filePath: file, secrets: () => ["t0k4"] });
		log("short", { message: "used t0k4 to authenticate" });
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain("t0k4");
		expect(text).toContain("***");
	});
});

describe("daemon 日志脱敏（#173 轮 2 / P2-2）", () => {
	it(
		"启动失败且错误消息里带凭证 ⇒ 盘上日志必须脱敏（强制泄漏形态）",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-log-leak-");
			BOXES.push(sb);
			const token = `${"z".repeat(24)}leak-token`;
			// 让"运行时目录"本身就是一个普通文件，且**路径里带 token**：ensureRuntimeDir 的
			// 结构化错误消息必然包含这个路径 ⇒ main.ts 的 daemon-fatal 必然把 token 交给 logger。
			const blocked = path.join(sb.dir, token);
			writeFileSync(blocked, "not a directory", { mode: 0o600 });

			const child = spawn(process.execPath, [DAEMON_ENTRY], {
				stdio: "ignore",
				env: {
					...process.env,
					NODE_OPTIONS: "",
					PI_ONEDEV_TOKEN: token,
					PI_ONEDEV_RUNTIME_DIR: blocked,
					PI_ONEDEV_DAEMON_LOG: sb.logPath,
				},
			});
			expect(await waitForExit(child)).toBe(18);

			const text = readFileSync(sb.logPath, "utf8");
			expect(text).toContain("daemon-fatal");
			expect(leaks(text, token)).toEqual([]);
			expect(text).toContain("***");
		}
	);

	it(
		"启动失败且错误消息里带**短**凭证 ⇒ 同样必须脱敏（W-2 的真实形态）",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-log-short-leak-");
			BOXES.push(sb);
			// 4 字符 token：轮 2 的 sanitize 有 `length >= 8` 地板 ⇒ 它会被原样写进 JSONL。
			const token = "t0k4";
			const blocked = path.join(sb.dir, token);
			writeFileSync(blocked, "not a directory", { mode: 0o600 });
			const child = spawn(process.execPath, [DAEMON_ENTRY], {
				stdio: "ignore",
				env: {
					...process.env,
					NODE_OPTIONS: "",
					PI_ONEDEV_TOKEN: token,
					PI_ONEDEV_RUNTIME_DIR: blocked,
					PI_ONEDEV_DAEMON_LOG: sb.logPath,
				},
			});
			expect(await waitForExit(child)).toBe(18);
			const text = readFileSync(sb.logPath, "utf8");
			expect(text).toContain("daemon-fatal");
			expect(text).not.toContain(token);
			expect(text).toContain("***");
		}
	);

	it(
		"旧锁（缺 startTicks）⇒ 启动即记录可执行诊断，且不抢锁、不碰 socket（轮 4 / W-4）",
		{ timeout: 30_000 },
		async () => {
			const sb = makeSandbox("w3-log-legacy-lock-");
			BOXES.push(sb);
			// 一个**活着的**持有者，但锁是旧版本写的（只有 pid/instanceId/startedAt）。
			// 判据是 fail-closed：无法证明"是不是同一条生命"⇒ 当成活锁（响亮失败优于双开）。
			const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
				stdio: "ignore",
			});
			const holderPid = holder.pid;
			if (holderPid === undefined) throw new Error("failed to spawn the lock holder");
			const legacy = {
				pid: holderPid,
				instanceId: "legacy-instance",
				startedAt: new Date().toISOString(),
			};
			writeFileSync(sb.lockPath, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
			const before = readFileSync(sb.lockPath);
			const child = spawn(process.execPath, [DAEMON_ENTRY, "--socket", sb.socketPath], {
				stdio: "ignore",
				env: {
					...process.env,
					NODE_OPTIONS: "",
					PI_ONEDEV_RUNTIME_DIR: sb.dir,
					PI_ONEDEV_DAEMON_LOG: sb.logPath,
				},
			});
			try {
				expect(await waitForExit(child)).toBe(17);
				const text = readFileSync(sb.logPath, "utf8");
				// W4：W6 doctor 需要一条**可执行**的诊断（缺什么字段、该怎么做），而不是一句 lost-ownership。
				expect(text).toContain("daemon-lock-legacy");
				expect(text).toContain("startTicks");
				// 未获锁 ⇒ 锁字节不变、不 bind socket、不删别人的锁。
				expect(readFileSync(sb.lockPath).equals(before)).toBe(true);
				expect(socketExists(sb)).toBe(false);
			} finally {
				holder.kill("SIGKILL");
			}
		}
	);

	it("正常会话全生命周期后，日志里没有任何凭证形态", { timeout: 40_000 }, async () => {
		const sb = makeSandbox("w3-log-clean-");
		BOXES.push(sb);
		const token = `${"y".repeat(24)}quiet-token`;
		const fake = await startFakeOneDev(() => ({ status: 200, body: { id: 1 } }));
		writeConfig(sb.configPath, { work: { server: fake.base, token } }, "work");
		await ensureDaemonInProcess(sb);
		const cli = new UdsOneDevClient({
			socketPath: sb.socketPath,
			account: {
				configPath: sb.configPath,
				selection: { kind: "explicit", accountName: "work" },
				server: fake.base,
				login: "work",
				credential: { kind: "token" },
			},
		});
		try {
			await cli.get("/issues");
			await cli.me();
		} finally {
			cli.close();
		}
		const pid = daemonPid(sb);
		expect(pid).not.toBeNull();
		process.kill(pid as number, "SIGTERM");
		// 🔴 先等**日志**、再等 socket（pi-onedev#181 轮 5 / review r4 的 W-2）：`runtime.ts` 的
		// shutdown 顺序是「删 socket → `disposeAll()`（异步回收 scoped 池）→ 写 daemon-stopped」，
		// 只等 socket 消失时日志可能还没落盘 ⇒ 本用例在 gate 上偶发红（r4 gate run2 实测）。
		// 两个事实**都仍然断言**，只是把等待条件对准真正的完成信号。
		await waitFor(
			() => {
				try {
					return readFileSync(sb.logPath, "utf8").includes("daemon-stopped");
				} catch {
					return false;
				}
			},
			15_000,
			"daemon logged daemon-stopped after SIGTERM"
		);
		await waitFor(() => !socketExists(sb), 10_000, "daemon socket removed after SIGTERM");

		const text = readFileSync(sb.logPath, "utf8");
		expect(text).toContain("daemon-started");
		expect(text).toContain("daemon-stopped");
		expect(leaks(text, token)).toEqual([]);
		await fake.close();
	});
});
