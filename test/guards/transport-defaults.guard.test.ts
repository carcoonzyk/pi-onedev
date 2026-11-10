/**
 * 守卫：传输默认值与"禁止静默回退"（pi-onedev#175；决议 #165 / 规划 §W5）。
 *
 * 三条判据：
 *  1. **恒 = UDS**（轮 6）：`makeClient()` 返回 `UdsOneDevClient`（经 JIT daemon 建连）。
 *     `PI_ONEDEV_TRANSPORT` 这个 env 开关已从工厂删除 —— 设什么取值都**不再有效果**，
 *     所以"业务用例把传输钉成 direct"在语义上不可能发生（不是被禁止，是没有旋钮）。
 *     Direct 只能由显式 `new DirectOneDevClient(...)` 构造（差分/适配器/故障注入）。
 *  2. **无静默回退**：daemon 不可用（这里是运行时目录是 symlink ⇒ DAEMON_SOCKET_INSECURE）
 *     必须原样抛出 `DAEMON_*`；假上游必须收到 **0** 个请求 —— 证明没有任何 `catch → Direct`。
 *     另加**census**：Pi 侧客户端构造只允许 `client-factory.ts` 一处；daemon 侧唯一合法的
 *     Direct 构造点是 `sessions/store.ts`，且它的全部导入者都在 `src/daemon/` 内。
 *  3. **零-op 预检仍是零 daemon**：`onedev_issue(action:"template")` 与 `descriptionEdits`
 *     用在非 update 上，都必须在 `makeClient()` **之前**返回。判据不是"返回值对"——而是
 *     把运行时目录换成一个**一碰就炸**的 symlink：只要代码走到 daemon 路径，调用就会
 *     以 DAEMON_SOCKET_INSECURE 失败；同时 socket / 锁 / 启动门文件都不得出现。
 *     账号用 **vaultKey**（不是明文 token）且 `PI_VAULT_BIN` 是记账假件：于是"零 vault"
 *     也能被断言（reviewer R1 / W-3：明文 token 的 fixture 永远走不到 vault，等于没断言）。
 *
 * 🔴 census 的三处逃逸面逐轮收口：
 *   - 轮 2 删掉了目录豁免（`daemon/` + `sessions/` 直接跳过），改成全域扫描 + 精确消费点
 *     清单，且把"`sessions/` 只被 daemon 导入"这个豁免前提本身钉成断言；
 *   - 轮 2 把导入者判据改成 `moduleSpecifiers`（单/双/反引号 + `import()` + `require`）；
 *   - 轮 3（reviewer R2 / P2-1）把构造点判据从**文本正则**换成**语法树计数**：
 *     同文件第二处 `new DirectOneDevClient(` 现在会出现在计数里（旧版 `.includes()` 按文件
 *     去重 ⇒ 变异体存活），而注释/字符串里的同名文本不再是节点（旧 `catch` 正则扫原始文本
 *     ⇒ 注释里出现 "catch" 就假红）。两条负控与一条正控就写在这条用例里。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DirectOneDevClient } from "../../src/client.js";
import { OneDevError } from "../../src/runtime/error.js";
import { makeClient } from "../../src/tool-runtime.js";
import { UdsOneDevClient } from "../../src/uds/client.js";
import {
	type Sandbox,
	cleanupSandbox,
	fakeVault,
	makeSandbox,
	socketExists,
	startFakeOneDev,
	writeConfig,
} from "../support/daemon-harness.js";
import { moduleSpecifiers } from "../support/module-specifiers.js";
import { fallbackInCatchSites, newExpressionCounts } from "../support/source-census.js";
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
 * 把环境指向沙箱（配置 + socket + 清空 env token）。
 *
 * 轮 6 起传输没有 env 旋钮：`makeClient()` 恒返回 UDS，故这里也不 stub
 * `PI_ONEDEV_TRANSPORT`（那个键在生产里已无人读取）。
 */
function pointEnvAt(box: Sandbox): void {
	vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
	vi.stubEnv("PI_ONEDEV_SOCKET_PATH", box.socketPath);
	vi.stubEnv("PI_ONEDEV_TOKEN", "");
}

function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

// ---------------------------------------------------------------------------
// census 基座：**全 src**（无目录豁免）
// ---------------------------------------------------------------------------
function srcTsFiles(dir: string = SRC): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" ? [] : srcTsFiles(full);
		return entry.name.endsWith(".ts") ? [full] : [];
	});
}

const relOf = (file: string): string => path.relative(SRC, file).split(path.sep).join("/");

/** 该文件里全部**相对**说明符解析后的绝对路径（覆盖 import / import() / require / export-from）。 */
function resolvedImports(file: string): string[] {
	return [...moduleSpecifiers(readFileSync(file, "utf8"))]
		.filter((specifier) => specifier.startsWith("."))
		.map((specifier) => path.resolve(path.dirname(file), specifier));
}

/**
 * `src/<relTarget>` 的导入者（`relTarget` 可以是文件 stem 或目录名）。
 * 同目录内部的互引不算"导入者"（被导入目录自己的文件不是消费者）。
 */
function importersOfModule(relTarget: string): string[] {
	const target = path.join(SRC, relTarget);
	return srcTsFiles()
		.filter((file) => file !== target && !file.startsWith(target + path.sep))
		.filter((file) =>
			resolvedImports(file).some(
				(resolved) =>
					resolved === target ||
					resolved === `${target}.js` ||
					resolved === `${target}.ts` ||
					resolved.startsWith(target + path.sep)
			)
		)
		.map(relOf)
		.sort();
}

/** src 全域的 `{rel, text}` 视图（AST census 的输入，与生产扫描域逐字相同）。 */
function srcSources(): Array<{ rel: string; text: string }> {
	return srcTsFiles().map((file) => ({ rel: relOf(file), text: readFileSync(file, "utf8") }));
}

describe("guard: 传输默认值 = UDS，direct 只允许显式（pi-onedev#175）", () => {
	it("makeClient() 恒返回 UdsOneDevClient（真 daemon）", async () => {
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

		// 轮 6：Direct 不再经工厂取得（env 开关已删）。显式构造那条路径只在差分/适配器/故障注入
		// 用例里出现（它们都不在受管业务清单 BUSINESS_UDS_FILES 里，故不需要豁免表）；业务回归的
		// 构造结算由 test/guards/direct-construction.guard.test.ts 负责，这里不重复造构造点。
		await fake.close();
	});

	it("PI_ONEDEV_TRANSPORT 在语义上已不存在：设成 direct（任意大小写/任意取值）仍返回 UdsOneDevClient", async () => {
		const box = sandbox("w5-td-noknob-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		writeConfig(box.configPath, { work: { server: fake.base, token: "tok-noknob" } }, "work");
		pointEnvAt(box);

		// 轮 6 的换向：不是"禁止把 env 钉成 direct"，而是**这个旋钮被删掉了**。
		// 因此判据是行为层的：无论写什么取值（合法 direct / 大写 / 空白包裹 / 曾经的非法值），
		// 工厂都只返回 UDS 客户端，且请求真的经 daemon 打到上游。
		const values = ["direct", "DIRECT", " Direct\n", "dial-up"];
		for (const value of values) {
			vi.stubEnv("PI_ONEDEV_TRANSPORT", value);
			const cli = await makeClient(undefined);
			try {
				expect(
					cli,
					`PI_ONEDEV_TRANSPORT=${JSON.stringify(value)} 又把工厂切到了 Direct —— env 开关长回来了`
				).not.toBeInstanceOf(DirectOneDevClient);
				expect(cli).toBeInstanceOf(UdsOneDevClient);
				await cli.get("/issues", { offset: 0, count: 1 });
			} finally {
				// 收尾对两种实现都安全：这样"红"只会来自上面的断言，不会来自 teardown 的形状差异。
				const closable = cli as unknown as { close?: () => void; dispose?: () => void };
				closable.close?.();
				closable.dispose?.();
			}
		}
		expect(socketExists(box), "UDS 客户端没有真的建连").toBe(true);
		expect(
			fake.requests.length,
			"请求没有经 daemon 打到上游（每个取值都该有一次真实往返）"
		).toBeGreaterThanOrEqual(values.length);
		await fake.close();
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

		const err = await makeClient(undefined).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(OneDevError);
		expect(causeCode(err)).toBe("DAEMON_SOCKET_INSECURE");
		// 没有静默回退：Direct 会立刻打这条上游。
		expect(fake.requests).toHaveLength(0);
		await fake.close();
	});

	it("census：客户端构造点全域精确，且「sessions/ 只属于 daemon」这一豁免前提本身被钉住", () => {
		// ① Pi 侧唯一构造点。daemon 侧唯一合法构造点是会话仓库（daemon 自己握凭证打上游）。
		//    这两条**不再靠目录豁免**：豁免本身就是逃逸面（reviewer R1 / P2-1）。
		//    🔴 判据是**出现次数**（AST NewExpression 计数），不是"哪些文件包含过这个前缀"：
		//    同一文件里第二处构造必须让计数变 2（reviewer R2 的变异 M-2 正是被按文件去重吃掉）。
		const sources = srcSources();
		//    轮 6：Pi 侧**零** Direct 构造（工厂恒 UDS，env 开关已删）。Pi 侧要 Direct 只能显式
		//    new，而 test/ 的那批显式构造由 business-uds 守卫按出现次数双向对账。
		expect(newExpressionCounts(sources, "DirectOneDevClient")).toEqual({
			"sessions/store.ts": 1,
		});
		expect(newExpressionCounts(sources, "UdsOneDevClient")).toEqual({ "client-factory.ts": 1 });

		// ①' 负控：同一文件两处构造 ⇒ 计数 2（旧的按文件去重在这里会返回 1）。
		expect(
			newExpressionCounts(
				[
					{
						rel: "probe.ts",
						text: "const a = new DirectOneDevClient(x);\nconst b = new DirectOneDevClient(y);\n",
					},
				],
				"DirectOneDevClient"
			)
		).toEqual({ "probe.ts": 2 });

		// ② 工厂的导入者只有一个（tool-runtime 的 makeClient）：工具不能绕过 makeClient 直接 createClient。
		//    判据走 moduleSpecifiers（单/双/反引号 + import() + require），不是只认双引号静态 import。
		expect(importersOfModule("client-factory"), "createClient 的消费者只有 makeClient").toEqual([
			"tool-runtime.ts",
		]);

		// ③ "sessions/ 只在 daemon 进程里用"是上面那条豁免的**前提**：它现在也是断言。
		//    数据双向对账：任何新增导入者（尤其 Pi 侧）⇒ 红；删掉现有的 ⇒ 也红。
		const sessionImporters = importersOfModule("sessions");
		expect(sessionImporters).toEqual(["daemon/diagnostics.ts", "daemon/runtime.ts"]);
		expect(sessionImporters.every((f) => f.startsWith("daemon/"))).toBe(true);

		// ⑤ 全 src（含 daemon/sessions）任何文件都不得把 Direct 构造写进 catch（静默回退的形态）。
		//    两种缩写都要抓：直接 `new DirectOneDevClient(` 与经 `directClient(...)` 转发
		//    （后者正是 R1 变异实测逃过纯 new 正则的形态）。
		//    🔴 判据是 CatchClause 的语法子树，不是正则扫原始文本：注释/字符串里出现 "catch"
		//    不再假红（reviewer R2 的 M-3 实例），而真的 catch 兜底必然命中。
		const probe = { className: "DirectOneDevClient", factoryNames: ["directClient"] };
		expect(
			fallbackInCatchSites(
				[
					{
						rel: "probe.ts",
						text: '// catch → new DirectOneDevClient(x) 只是注释\nconst note = "catch fallback directClient(y)";\nconst ok = 1;\n',
					},
				],
				probe
			),
			"注释/字符串里的 catch 文本不得判红（旧正则的假红面）"
		).toEqual([]);
		expect(
			fallbackInCatchSites(
				[{ rel: "probe.ts", text: "try { a(); } catch { return directClient(b); }" }],
				probe
			),
			"真 catch → directClient 必须命中（否则判据只是'看不见'）"
		).toHaveLength(1);
		expect(fallbackInCatchSites(srcSources(), probe)).toEqual([]);
	});
});

describe("guard: 零-op 预检不启动 daemon（零 HTTP / 零 vault / 零 spawn）", () => {
	/**
	 * 一碰就炸的运行时目录（symlink）+ 可达假上游 + **会记账的 vault**：
	 * 走到 daemon 路径 ⇒ DAEMON_SOCKET_INSECURE；走到 vault ⇒ 记账数变 1。
	 */
	function explodingEnv(box: Sandbox, server: string): { calls: () => number } {
		const vault = fakeVault(box, ["secret-from-vault"]);
		writeConfig(box.configPath, { work: { server, vaultKey: "zero-op/key" } }, "work");
		const real = path.join(box.dir, "real-runtime");
		mkdirSync(real, { mode: 0o700 });
		const link = path.join(box.dir, "linked-runtime");
		symlinkSync(real, link);
		vi.stubEnv("PI_ONEDEV_CONFIG_FILE", box.configPath);
		vi.stubEnv("PI_ONEDEV_TOKEN", "");
		vi.stubEnv("PI_ONEDEV_SOCKET_PATH", path.join(link, "daemon.sock"));
		vi.stubEnv("PI_VAULT_BIN", vault.bin);
		return vault;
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

	it("action=template：返回模板目录/渲染结果，且不启动 daemon、不碰 vault", async () => {
		const box = sandbox("w5-td-zero-template-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		const vault = explodingEnv(box, fake.base);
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
		expect(vault.calls(), "零-op 预检不该碰 vault").toBe(0);
		noDaemonArtifacts(box);
		await fake.close();
	});

	it("descriptionEdits 用在非 update 上：VALIDATION 信封，且不启动 daemon、不碰 vault", async () => {
		const box = sandbox("w5-td-zero-edits-");
		const fake = await startFakeOneDev(() => ({ status: 200, body: [] }));
		const vault = explodingEnv(box, fake.base);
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
		expect(vault.calls(), "前置校验不该碰 vault").toBe(0);
		noDaemonArtifacts(box);
		await fake.close();
	});
});
