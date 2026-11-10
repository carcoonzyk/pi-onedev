/**
 * 守卫：传输默认值与"禁止静默回退"（pi-onedev#175；决议 #165 / 规划 §W5）。
 *
 * 三条判据：
 *  1. **默认 = UDS**：`makeClient()` 返回 `UdsOneDevClient`（经 JIT daemon 建连）；
 *     `PI_ONEDEV_TRANSPORT=direct` 是**显式**开发/回退开关，未知取值响亮报错（不静默当 uds）。
 *  2. **无静默回退**：daemon 不可用（这里是运行时目录是 symlink ⇒ DAEMON_SOCKET_INSECURE）
 *     必须原样抛出 `DAEMON_*`；假上游必须收到 **0** 个请求 —— 证明没有任何 `catch → Direct`。
 *     另加**census**：Pi 侧客户端构造只允许 `client-factory.ts` 一处，且必须位于
 *     `transportKind(...) === "direct"` 分支内、前面不得有 catch 兜底。
 *  3. **零-op 预检仍是零 daemon**：`onedev_issue(action:"template")` 与 `descriptionEdits`
 *     用在非 update 上，都必须在 `makeClient()` **之前**返回。判据不是"返回值对"——而是
 *     把运行时目录换成一个**一碰就炸**的 symlink：只要代码走到 daemon 路径，调用就会
 *     以 DAEMON_SOCKET_INSECURE 失败；同时 socket / 锁 / 启动门文件都不得出现。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { transportKind } from "../../src/client-factory.js";
import { DirectOneDevClient } from "../../src/client.js";
import { OneDevError } from "../../src/runtime/error.js";
import { makeClient } from "../../src/tool-runtime.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import {
	type Sandbox,
	cleanupSandbox,
	makeSandbox,
	socketExists,
	startFakeOneDev,
	writeConfig,
} from "../support/daemon-harness.js";
import { collectToolExecutors } from "../support/tool-surface-snapshot.js";

const ENTRY = new URL("../../dist/index.js", import.meta.url).href;
const SRC = path.resolve(import.meta.dirname, "../../src");

const boxes: Sandbox[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const box of boxes.splice(0)) cleanupSandbox(box);
});

function sandbox(prefix: string): Sandbox {
	const box = makeSandbox(prefix);
	boxes.push(box);
	return box;
}

/**
 * 把环境指向沙箱。`transport` 缺省为 **uds**（空字符串 = 不设变量 = 生产默认）；
 * 全局夹具 `test/setup.ts` 为既有业务用例钉了 direct，所以这里必须显式覆盖。
 */
function pointEnvAt(box: Sandbox, transport = ""): void {
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", box.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
	vi.stubEnv("PI_ONEDEV_TRANSPORT", transport);
}

function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

/**
 * Pi 侧源码（census 域）：**排除 daemon 进程内的会话/上游装配**。
 *
 * `src/sessions/store.ts` 合法地构造 `DirectOneDevClient`——那是 daemon 自己握凭证、
 * 对着 OneDev 发请求的那条腿（决议 #165：daemon 管传输与凭证）。禁回退的判据只针对
 * **Pi 进程侧**：工具拿到 UDS 之后不得再有一个"直连兜底"的构造点。
 */
function piSideSrcFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "daemon" || entry.name === "sessions")
				return [];
			return piSideSrcFiles(full);
		}
		return entry.name.endsWith(".ts") ? [full] : [];
	});
}

describe("guard: 传输默认值 = UDS，direct 只允许显式（pi-onedev#175）", () => {
	it("默认 makeClient() ⇒ UdsOneDevClient；显式 direct ⇒ DirectOneDevClient", async () => {
		const box = sandbox("w5-td-default-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		writeConfig(box.configPath, { work: { server: fake.base, token: "tok-td" } }, "work");
		pointEnvAt(box);

		const uds = await makeClient(undefined);
		try {
			expect(uds).toBeInstanceOf(UdsOneDevClient);
			expect(uds).not.toBeInstanceOf(DirectOneDevClient);
			expect(socketExists(box)).toBe(true);
		} finally {
			(uds as unknown as { close(): void }).close();
		}

		vi.stubEnv("PI_ONEDEV_TRANSPORT", "direct");
		const direct = await makeClient(undefined);
		try {
			expect(direct).toBeInstanceOf(DirectOneDevClient);
		} finally {
			(direct as unknown as { dispose(): void }).dispose();
		}
		await fake.close();
	});

	it("未知传输取值 ⇒ 结构化 CONFIG_INVALID，不静默当 uds、也不启动 daemon", () => {
		const box = sandbox("w5-td-unknown-");
		writeConfig(box.configPath, { work: { server: "http://127.0.0.1:9", token: "tok-x" } }, "work");
		pointEnvAt(box, "dial-up");
		expect(() => transportKind()).toThrowError(OneDevError);
		try {
			transportKind();
		} catch (err) {
			expect(causeCode(err)).toBe("CONFIG_INVALID");
			expect((err as Error).message).toContain("PI_ONEDEV_TRANSPORT");
		}
		expect(existsSync(box.socketPath)).toBe(false);
		expect(existsSync(box.lockPath)).toBe(false);
	});
});

describe("guard: daemon 不可用 ⇒ DAEMON_* 向上抛，禁止 catch→Direct 静默回退", () => {
	it("运行时目录是 symlink ⇒ DAEMON_SOCKET_INSECURE，且假上游收到 0 个请求（没有回退直连）", async () => {
		const box = sandbox("w5-td-nofallback-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		writeConfig(box.configPath, { work: { server: fake.base, token: "tok-nf" } }, "work");
		// 一碰就炸的运行时目录：lstat 是 symlink ⇒ ensureRuntimeDir fail-closed。
		const real = path.join(box.dir, "real-runtime");
		mkdirSync(real, { mode: 0o700 });
		const link = path.join(box.dir, "linked-runtime");
		symlinkSync(real, link);
		vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
		vi.stubEnv("PI_ONEDEV_TOKEN", "");
		vi.stubEnv("PI_ONEDEV_SOCKET_PATH", path.join(link, "daemon.sock"));
		vi.stubEnv("PI_ONEDEV_TRANSPORT", "");

		const err = await makeClient(undefined).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeCode(err)).toBe("DAEMON_SOCKET_INSECURE");
		// 没有静默回退：Direct 会立刻打这条上游。
		expect(fake.requests).toHaveLength(0);
		await fake.close();
	});

	it("census：Pi 侧只有工厂能构造客户端，且工厂只有一个导入者", () => {
		const sites = piSideSrcFiles(SRC).flatMap((file) =>
			[...readFileSync(file, "utf8").matchAll(/new DirectOneDevClient\(/g)].map(() => file)
		);
		expect(sites.map((f) => path.relative(SRC, f))).toEqual(["client-factory.ts"]);

		// 另一种 "绕过工厂" 的形态：工具层自己 new 一个 UDS 客户端。同样必须零处。
		const udsSites = piSideSrcFiles(SRC)
			.filter((file) => readFileSync(file, "utf8").includes("new UdsOneDevClient("))
			.map((file) => path.relative(SRC, file));
		expect(udsSites, "Pi 侧 UDS 客户端只允许工厂构造").toEqual(["client-factory.ts"]);
		// 工厂的导入者只有一个（tool-runtime 的 makeClient）：工具不能绕过 makeClient 直接 createClient。
		const importers = piSideSrcFiles(SRC)
			.filter((file) => /from "\.{1,2}\/client-factory\.js"/.test(readFileSync(file, "utf8")))
			.map((file) => path.relative(SRC, file));
		expect(importers, "createClient 的消费者只有 makeClient").toEqual(["tool-runtime.ts"]);

		const source = readFileSync(path.join(SRC, "client-factory.ts"), "utf8");
		// ① 工厂里唯一的直连入口就是显式开关那一行（不是"某个分支里恰好也 new 了一个"）。
		expect(source).toContain('if (transportKind() === "direct") return directClient(account);');
		// ② 构造发生在 directClient 函数体内。
		const start = source.indexOf("async function directClient");
		expect(start).toBeGreaterThan(0);
		const end = source.indexOf("\n}", start);
		expect(source.slice(start, end)).toContain("new DirectOneDevClient(");
		// ③ Pi 侧任何文件都不得把 Direct 构造写进 catch（静默回退的形态）。
		for (const file of piSideSrcFiles(SRC)) {
			expect(
				readFileSync(file, "utf8"),
				`${path.relative(SRC, file)} 出现 catch → Direct 兜底`
			).not.toMatch(/catch[\s\S]{0,240}new DirectOneDevClient\(/);
		}
	});
});

describe("guard: 零-op 预检不启动 daemon（零 HTTP / 零 vault / 零 spawn）", () => {
	/** 一碰就炸的运行时目录（symlink）+ 可达假上游：走到 daemon 路径就会响亮失败。 */
	function explodingEnv(box: Sandbox, server: string): void {
		writeConfig(box.configPath, { work: { server, token: "tok-zero" } }, "work");
		const real = path.join(box.dir, "real-runtime");
		mkdirSync(real, { mode: 0o700 });
		const link = path.join(box.dir, "linked-runtime");
		symlinkSync(real, link);
		vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
		vi.stubEnv("PI_ONEDEV_TOKEN", "");
		vi.stubEnv("PI_ONEDEV_SOCKET_PATH", path.join(link, "daemon.sock"));
		vi.stubEnv("PI_ONEDEV_TRANSPORT", "");
	}

	function noDaemonArtifacts(box: Sandbox): void {
		for (const file of [
			box.socketPath,
			box.lockPath,
			box.statePath,
			path.join(box.runtimeDir, "daemon.spawn"),
		]) {
			expect(existsSync(file), `零-op 预检不该产生 ${file}`).toBe(false);
		}
	}

	it("action=template：返回模板目录/渲染结果，且不启动 daemon", async () => {
		const box = sandbox("w5-td-zero-template-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		explodingEnv(box, fake.base);
		const tools = await collectToolExecutors(ENTRY);
		const runTool = tools.get("onedev_issue");
		expect(runTool).toBeDefined();

		const catalog = await runTool?.("zero-1", { action: "template" });
		expect(catalog?.content[0]?.text).toContain("templates");
		const rendered = await runTool?.("zero-2", {
			action: "template",
			templateKind: "task",
			templateVars: { question: "零-op 预检" },
		});
		expect(rendered?.content[0]?.text).toContain("零-op 预检");

		expect(fake.requests).toHaveLength(0);
		noDaemonArtifacts(box);
		await fake.close();
	});

	it("descriptionEdits 用在非 update 上：VALIDATION 信封，且不启动 daemon", async () => {
		const box = sandbox("w5-td-zero-edits-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		explodingEnv(box, fake.base);
		const tools = await collectToolExecutors(ENTRY);
		const result = await tools.get("onedev_issue")?.("zero-3", {
			action: "get",
			ref: "demo/proj#1",
			descriptionEdits: [{ oldText: "a", newText: "b" }],
		});
		const envelope = JSON.parse(result?.content[0]?.text ?? "{}") as {
			status?: string;
			code?: string;
		};
		expect(envelope).toMatchObject({ status: "error", code: "VALIDATION" });
		expect(fake.requests).toHaveLength(0);
		noDaemonArtifacts(box);
		await fake.close();
	});
});
