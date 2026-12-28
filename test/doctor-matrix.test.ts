/**
 * /onedev-doctor 验收矩阵（pi-onedev#176）：未启动 / 正常 / 陈旧 socket / major 不兼容 /
 * vault 失败 / 401 / 上游超时 / RUNTIME_BUSY。
 *
 * 每个场景断言三件事（缺一不算通过）：
 *  1. 对应 item 的 status 与总分三态；
 *  2. **其它安全项仍被检查**（单项失败不阻断：注册面/配置/daemon 项照常有结论）；
 *  3. 报告（文本 + JSON）里 0 处凭证 canary（含错误分支）。
 *
 * 全部跑**真实生产路径**：dist 产物 + 真 UDS + 真 daemon 子进程 + 真假上游 HTTP；
 * RUNTIME_BUSY 用真实协议对端（真 socket + 真帧）制造，因为把队列灌满 320 并发是负载
 * 测试而不是语义测试，队列满 → RUNTIME_BUSY 的判据在 daemon-pool 用例里已被钉住。
 */
import { chmodSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameDecoder, encodeFrame } from "../src/protocol/frame.js";
import {
	type Sandbox,
	basicToken,
	cleanupSandbox,
	ensureDaemonInProcess,
	fakeVault,
	lockedVault,
	makeSandbox,
	staleSocketFile,
	startFakeOneDev,
	waitFor,
	writeConfig,
} from "./support/daemon-harness.js";

const TOKEN = "canary-token-w6-matrix";
const TOKEN_B64 = Buffer.from(`alice:${TOKEN}`, "utf8").toString("base64");
const TOOLS = [
	"onedev_issue",
	"onedev_comment",
	"onedev_frontier",
	"onedev_pull",
	"onedev_build",
	"onedev_plan",
	"onedev_meta",
	"onedev_attach",
	"onedev_migrate",
	"onedev_settings",
];

type RunDoctor = (opts?: {
	account?: string;
	toolNames?: readonly string[] | null;
	timeouts?: { meMs?: number; statusMs?: number };
}) => Promise<Report>;
interface Item {
	id: string;
	status: "PASS" | "WARN" | "FAIL" | "NOT_RUN";
	detail: string;
	hint: string;
}
interface Report {
	generatedAt: string;
	account: string;
	server: string;
	configPath: string;
	daemonStartedByDoctor: boolean;
	items: Item[];
	notes: string[];
	summary: {
		verdict: "HEALTHY" | "DEGRADED" | "UNHEALTHY";
		total: number;
		pass: number;
		warn: number;
		fail: number;
		notRun: number;
	};
}

const runDoctor = (await import("../dist/doctor/run.js")).runDoctor as RunDoctor;
const renderText = (await import("../dist/doctor/render-text.js")).renderText as (
	r: Report
) => string;
const renderJson = (await import("../dist/doctor/render-json.js")).renderJson as (
	r: Report
) => string;

const boxes: Sandbox[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const close of closers.splice(0).reverse()) await close();
	for (const box of boxes.splice(0)) cleanupSandbox(box);
});

function sandbox(prefix: string): Sandbox {
	const box = makeSandbox(prefix);
	boxes.push(box);
	return box;
}

function installEnv(box: Sandbox, extra: Record<string, string> = {}): void {
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", box.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
	vi.stubEnv("PI_ONEDEV_SERVER", "");
	vi.stubEnv("PI_ONEDEV_DAEMON_LOG", box.logPath);
	for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
}

function itemOf(report: Report, id: string): Item {
	const item = report.items.find((entry) => entry.id === id);
	if (item === undefined)
		throw new Error(`报告里缺 ${id}（items=${report.items.map((i) => i.id).join(",")}）`);
	return item;
}

/** 每一项都被检查过：17 个 id 不重复、不缺失（单项失败不阻断的机器判据）。 */
function assertAllItemsPresent(report: Report, opts: { configFile?: "PASS" | "FAIL" } = {}): void {
	expect(report.items).toHaveLength(17);
	expect(new Set(report.items.map((i) => i.id)).size).toBe(17);
	expect(itemOf(report, "extension.tools").status).toBe("PASS");
	expect(itemOf(report, "config.file").status).toBe(opts.configFile ?? "PASS");
	expect(itemOf(report, "daemon.socket").status).not.toBe("NOT_RUN");
	// 三项协议观测必须**分开**在场（#176 验收项 1–3）。
	for (const id of ["protocol.violations", "protocol.evicted-late", "protocol.evicted-overflowed"])
		expect(report.items.some((i) => i.id === id)).toBe(true);
	// 溢出后可能含合法晚到帧的口径提醒必须在（文本 + JSON 同源）。
	expect(report.notes.join("\n")).toContain("可能");
}

function assertNoCanary(report: Report, extraSecrets: string[] = []): void {
	const text = renderText(report);
	const json = renderJson(report);
	for (const out of [text, json]) {
		expect(out).not.toContain(TOKEN);
		expect(out).not.toContain(TOKEN_B64);
		for (const secret of extraSecrets) expect(out).not.toContain(secret);
	}
}

describe("doctor 验收矩阵（pi-onedev#176）", () => {
	it("未启动：走标准 JIT 体检并显著标注「由 doctor 启动」", async () => {
		const box = sandbox("w6-doctor-a-");
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box);

		const report = await runDoctor({ toolNames: TOOLS });
		expect(report.daemonStartedByDoctor).toBe(true);
		expect(itemOf(report, "daemon.hello").status).toBe("PASS");
		expect(itemOf(report, "daemon.hello").detail).toContain("doctor 的标准 JIT 路径");
		expect(report.notes.join("\n")).toContain("doctor 的标准 JIT 路径");
		expect(itemOf(report, "upstream.me").status).toBe("PASS");
		// 三项协议观测都真的读到了（删掉 gather-probe 里的 readObservation ⇒ 这里 FAIL）。
		expect(itemOf(report, "protocol.violations").status).toBe("PASS");
		expect(itemOf(report, "protocol.evicted-overflowed").status).toBe("PASS");
		// me 缓存年龄来自客户端自己的写入时刻（删掉 meCacheStamp ⇒ 变成"me 缓存=无"）。
		expect(itemOf(report, "account.session").detail).toContain("me 缓存年龄=");
		expect(report.summary.verdict).toBe("HEALTHY");
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("正常（daemon 已在运行）：只读握手 + 状态查询，不续租（idle 不变、uptime 单调）", async () => {
		const box = sandbox("w6-doctor-b-");
		// 上游故意慢 1.2s：doctor 的连接必须**跨过至少两个租约 tick**（500ms），
		// 否则"续租"这条断言会因时序而恒绿（实测：<500ms 的体检跑不进任何 tick）。
		const srv = await startFakeOneDev(() => ({
			status: 200,
			body: { id: 7, name: "alice" },
			delayMs: 1200,
		}));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box, { PI_ONEDEV_IDLE_MS: "60000" });
		await ensureDaemonInProcess(box);

		const { resolveClientTarget } = await import("../dist/account-target.js");
		const { UdsOneDevClient } = await import("../dist/uds/client.js");
		const readStatus = async () => {
			const target = resolveClientTarget(undefined);
			const cli = new UdsOneDevClient({ socketPath: box.socketPath, account: target.descriptor });
			try {
				return await cli.runtimeStatus();
			} finally {
				cli.close();
			}
		};
		// 让租约进入"空闲"状态后再读起点：连接建立期间 idleSince 为 null（busy）。
		const settle = async () => {
			await new Promise((resolve) => setTimeout(resolve, 700));
			return readStatus();
		};
		const busy = await readStatus();
		const idleStart = await settle();
		const lease = idleStart.detail as {
			runtime: { extra: { lease: { idleSince: number | null } } };
		};
		const startIdle = lease.runtime.extra.lease.idleSince;
		expect(typeof startIdle).toBe("number");

		const report = await runDoctor({ toolNames: TOOLS });
		expect(report.daemonStartedByDoctor).toBe(false);
		expect(itemOf(report, "daemon.hello").status).toBe("PASS");
		expect(itemOf(report, "daemon.hello").detail).toContain("已在运行");
		expect(itemOf(report, "daemon.hello").detail).toContain("未续租");
		expect(report.summary.verdict).toBe("HEALTHY");

		const after = await settle();
		const afterLease = after.detail as {
			runtime: { extra: { lease: { idleSince: number | null } } };
		};
		// 🔴 不续租：idle 起点一个字都没动（doctor 的 me 调用若被记成 "work"，这里会变成 now）。
		expect(afterLease.runtime.extra.lease.idleSince).toBe(startIdle);
		// uptime 继续单调（只读探测没有重置/重启 daemon）。
		expect(after.uptimeMs).toBeGreaterThan(busy.uptimeMs);
		expect(after.instanceId).toBe(busy.instanceId);
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 90_000);

	it("陈旧 socket：JIT 由持锁 daemon 回收，doctor 自己不动它，报告 WARN", async () => {
		const box = sandbox("w6-doctor-c-");
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box);
		await staleSocketFile(box.socketPath);

		const report = await runDoctor({ toolNames: TOOLS });
		expect(report.daemonStartedByDoctor).toBe(true);
		const hello = itemOf(report, "daemon.hello");
		expect(hello.status).toBe("WARN");
		expect(hello.detail).toContain("陈旧 socket");
		expect(report.summary.verdict).toBe("DEGRADED");
		// daemon 自己的事实：确实替换了陈旧 socket（不是 doctor 删的）。
		const { resolveClientTarget } = await import("../dist/account-target.js");
		const { UdsOneDevClient } = await import("../dist/uds/client.js");
		const target = resolveClientTarget(undefined);
		const cli = new UdsOneDevClient({ socketPath: box.socketPath, account: target.descriptor });
		try {
			const status = await cli.runtimeStatus();
			const detail = status.detail as { runtime: { extra: { replacedStaleSocket: boolean } } };
			expect(detail.runtime.extra.replacedStaleSocket).toBe(true);
		} finally {
			cli.close();
		}
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("major 不兼容：daemon.hello FAIL（DAEMON_INCOMPATIBLE），其余安全项仍被检查", async () => {
		const box = sandbox("w6-doctor-d-");
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box, { PI_ONEDEV_PROTOCOL_MAJOR: "2" });
		await expect(
			ensureDaemonInProcess(box, { extraEnv: { PI_ONEDEV_PROTOCOL_MAJOR: "2" } })
		).rejects.toThrow();

		const report = await runDoctor({ toolNames: TOOLS });
		const hello = itemOf(report, "daemon.hello");
		expect(hello.status).toBe("FAIL");
		expect(hello.detail).toContain("major 不兼容");
		expect(itemOf(report, "upstream.me").status).toBe("NOT_RUN");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		expect(report.daemonStartedByDoctor).toBe(false); // 不兼容 ⇒ doctor 不尝试替换
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("vault 失败：account.credential FAIL 读 cause.code（CREDENTIAL_LOCKED）", async () => {
		const box = sandbox("w6-doctor-e-");
		const vault = lockedVault(box);
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, vaultKey: "w6key" } }, "work");
		installEnv(box, { PI_VAULT_BIN: vault });

		const report = await runDoctor({ toolNames: TOOLS });
		const credential = itemOf(report, "account.credential");
		expect(credential.status).toBe("FAIL");
		expect(credential.detail).toContain("CREDENTIAL_LOCKED");
		expect(itemOf(report, "account.session").status).toBe("NOT_RUN");
		expect(itemOf(report, "upstream.me").status).toBe("FAIL");
		expect(itemOf(report, "upstream.me").detail).toContain("CREDENTIAL_LOCKED");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		assertAllItemsPresent(report);
		assertNoCanary(report, ["w6key"]);
	}, 60_000);

	it("401：凭证被上游拒绝，单刷一次后仍失败 ⇒ 报告 FAIL 且不泄密", async () => {
		const box = sandbox("w6-doctor-f-");
		const srv = await startFakeOneDev((req) => ({
			status: 401,
			// 恶意的上游：把收到的 token 原文回显进错误体（脱敏路径的最坏形态）。
			body: { message: `invalid token ${basicToken(req.authorization)}` },
		}));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box);

		const report = await runDoctor({ toolNames: TOOLS });
		const upstream = itemOf(report, "upstream.me");
		expect(upstream.status).toBe("FAIL");
		expect(upstream.detail).toContain("401");
		expect(itemOf(report, "account.credential").status).toBe("FAIL");
		expect(itemOf(report, "account.credential").detail).toContain("401");
		// W-2：会话账本（lastAuth/me 缓存）会被本次 me 探针写 ⇒ 取样来源必须标注，
		// 否则长跑 daemon 上 doctor 会把自己的失败报成"历史状态"（自证其罪）。
		expect(itemOf(report, "account.session").detail).toContain("本次 doctor 的 me 探针");
		// 最近错误的**阶段与尝试次数**来自结构化病因（删掉 lastAuth.phase/attempts ⇒ 这里没有 code/phase）。
		expect(itemOf(report, "runtime.recent-error").detail).toContain("code=HTTP_STATUS");
		expect(itemOf(report, "runtime.recent-error").detail).toContain("phase=response");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		// 会话级 single-flight 刷新：首发 401 ⇒ 重取凭证再试一次 ⇒ 至少 2 次上游请求。
		await waitFor(() => srv.requests.length >= 2, 5000, "401 单刷重试");
		expect(srv.requests.length).toBeGreaterThanOrEqual(2);
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("上游超时：doctor 侧有界超时（不拖住其余项），报 FAIL 且点名超时", async () => {
		const box = sandbox("w6-doctor-g-");
		const srv = await startFakeOneDev(() => ({
			status: 200,
			body: { id: 7, name: "alice" },
			delayMs: 5000,
		}));
		closers.push(() => srv.close());
		writeConfig(box.configPath, { work: { server: srv.base, token: TOKEN } }, "work");
		installEnv(box);

		const started = Date.now();
		const report = await runDoctor({ toolNames: TOOLS, timeouts: { meMs: 300 } });
		const elapsed = Date.now() - started;
		const upstream = itemOf(report, "upstream.me");
		expect(upstream.status).toBe("FAIL");
		expect(upstream.detail).toContain("doctor 超时");
		expect(itemOf(report, "daemon.hello").status).toBe("PASS");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		// 有界：8s 默认预算被压到 300ms ⇒ 整轮体检必须远小于默认值。
		expect(elapsed).toBeLessThan(8000);
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("配置损坏：病因读 err.cause.code（CONFIG_INVALID），不是从 parse 文案里猜", async () => {
		const box = sandbox("w6-doctor-i-");
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		// 真实损坏形态：JSON 语法错（loadConfig 包成 "cannot parse config file …"）。
		writeFileSync(box.configPath, "{ not json", { mode: 0o600 });
		chmodSync(box.configPath, 0o600);
		installEnv(box);

		const report = await runDoctor({ toolNames: TOOLS });
		const file = itemOf(report, "config.file");
		expect(file.status).toBe("FAIL");
		expect(file.detail).toContain("CONFIG_INVALID");
		expect(itemOf(report, "config.parse").status).toBe("FAIL");
		expect(itemOf(report, "config.parse").detail).toContain("CONFIG_INVALID");
		expect(itemOf(report, "upstream.me").status).toBe("NOT_RUN");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		// 其余安全项仍被检查（daemon 层不依赖配置，照常给结论）。
		expect(itemOf(report, "extension.tools").status).toBe("PASS");
		expect(itemOf(report, "daemon.dir").status).toBe("PASS");
		assertAllItemsPresent(report, { configFile: "FAIL" });
	}, 60_000);

	it("账号名写错：config.file 仍 PASS，config.parse FAIL 且指引指向账号选择（P2-1）", async () => {
		const box = sandbox("w6-doctor-j-");
		const srv = await startFakeOneDev(() => ({ status: 200, body: { id: 7, name: "alice" } }));
		closers.push(() => srv.close());
		writeConfig(
			box.configPath,
			{ work: { server: srv.base, token: TOKEN }, home: { server: srv.base, token: TOKEN } },
			"work"
		);
		installEnv(box);
		await ensureDaemonInProcess(box);

		// 文件完全正常，只有账号名写错：这不是"配置写坏了"。
		const report = await runDoctor({ account: "typoo", toolNames: TOOLS });
		const file = itemOf(report, "config.file");
		expect(file.status).toBe("PASS");
		expect(file.detail).not.toContain("unknown account");
		expect(file.hint).not.toContain("JSON 形状");

		const parse = itemOf(report, "config.parse");
		expect(parse.status).toBe("FAIL");
		expect(parse.detail).toContain('unknown account "typoo"');
		expect(parse.detail).toContain("CONFIG_INVALID");
		expect(parse.hint).toContain("accounts[name]");
		// 文件层的事实仍然在场：账号清单与默认账号照常读出来（用户据此改名字）。
		expect(parse.detail).not.toContain("0 个账号");
		// 没有解析出账号 ⇒ 不建客户端；基本认证读取没发生 ⇒ fail-closed UNHEALTHY。
		expect(itemOf(report, "account.identity").status).toBe("NOT_RUN");
		expect(itemOf(report, "upstream.me").status).toBe("NOT_RUN");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);

	it("RUNTIME_BUSY：daemon 背压拒绝，与协议违规/上游失败可区分", async () => {
		const box = sandbox("w6-doctor-h-");
		writeConfig(box.configPath, { work: { server: "http://127.0.0.1:9", token: TOKEN } }, "work");
		installEnv(box);
		const server = await startBusyPeer(box.socketPath);
		closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

		const report = await runDoctor({ toolNames: TOOLS });
		const upstream = itemOf(report, "upstream.me");
		expect(upstream.status).toBe("FAIL");
		expect(upstream.detail).toContain("RUNTIME_BUSY");
		expect(upstream.detail).toContain("attempts=0"); // 背压拒绝 = 请求一次都没发出去
		expect(itemOf(report, "daemon.hello").status).toBe("PASS");
		expect(itemOf(report, "protocol.violations").status).toBe("PASS");
		expect(report.summary.verdict).toBe("UNHEALTHY");
		assertAllItemsPresent(report);
		assertNoCanary(report);
	}, 60_000);
});

/** 真实协议对端：hello/runtime.status 正常，me 回结构化 RUNTIME_BUSY（daemon 的真实信封）。 */
async function startBusyPeer(socketPath: string): Promise<net.Server> {
	const server = net.createServer((socket) => {
		const decoder = new FrameDecoder();
		const send = (frame: Record<string, unknown>) => socket.write(encodeFrame(frame));
		socket.on("error", () => undefined);
		socket.on("data", (chunk: Buffer) => {
			for (const line of decoder.push(chunk)) {
				const frame = JSON.parse(line) as { id: string; op: string };
				if (frame.op === "hello") {
					send({
						id: frame.id,
						ok: true,
						result: {
							protocolMajor: 1,
							protocolMinor: 0,
							instanceId: "busy-peer",
							serverVersion: "9.9.9",
						},
					});
					continue;
				}
				if (frame.op === "runtime.status") {
					send({
						id: frame.id,
						ok: true,
						result: {
							instanceId: "busy-peer",
							serverVersion: "9.9.9",
							protocolMajor: 1,
							protocolMinor: 0,
							uptimeMs: 1234,
							connections: 1,
							activeRequests: 64,
							detail: {
								sessions: [],
								runtime: {
									connections: 1,
									activeRequests: 64,
									extra: {
										lease: {
											connections: 1,
											activeRequests: 64,
											idleSince: null,
											idleMs: 900000,
											lastWorkAt: 0,
										},
										stateWrites: 1,
										replacedStaleSocket: false,
									},
								},
							},
						},
					});
					continue;
				}
				send({
					id: frame.id,
					ok: false,
					error: {
						code: "RUNTIME_BUSY",
						message: "runtime busy: bounded queue full (256 waiting)",
					},
				});
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	return server;
}
