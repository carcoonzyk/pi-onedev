/**
 * W4 传输接线的**全域 census 守卫**（pi-onedev#174；裁决 A 的机器可执行红线）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它（不是"再写一遍行为用例"）
 * ---------------------------------------------------------------------------
 * 裁决 A 的红线有三条，每一条都能被"合法改动"悄悄绕过，而行为用例**全绿**：
 *   1. `setGlobalDispatcher` / `install` 一旦出现，宿主 Pi 的全局 dispatcher 被换掉，
 *      所有直连流量（含其它插件）都会走我们的池——但 daemon 侧行为完全正常；
 *   2. `undici` 被 client.ts 直接 import，Direct 路径（Pi 宿主内）就加载了一份传输库，
 *      而"daemon 路径的池"依旧工作；
 *   3. 池在第二处被构造（例如每请求一个），连接复用归因失效，而单请求用例看不出来。
 * 这三条都只能用**结构事实**（扫描域 = 整棵 src）来判，所以本文件不写"某个文件里没出现某词"
 * 的哨兵，而是枚举全部 .ts 后再断言集合。
 *
 * 域纪律（WCN D3）：扫描域必须等于生产事实域（src/ 整棵树），并做**域外同形反证**
 * （一个不存在的名字必须解析成空集；域内必须包含非 daemon 的文件）。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import {
	EnvHttpProxyAgent,
	getGlobalDispatcher,
	install,
	setGlobalDispatcher,
	fetch as undiciFetch,
} from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { createPool } from "../../src/daemon/pool.js";
import {
	filesLoadingPackage,
	loadsPackage,
	moduleSpecifiers,
} from "../support/module-specifiers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SRC = path.join(REPO_ROOT, "src");

interface SourceFile {
	rel: string;
	text: string;
}

/**
 * 去掉行注释与块注释：census 判的是**代码事实**，不是文档里提到的词。
 *
 * 🔴 病史：pool.ts 的文档注释里写着"绝不 setGlobalDispatcher / install"，未剥离注释的判据
 * 会把这条**遵守红线的声明**本身判成违规。注释不是调用点，剥离后扫描才对齐"生产事实域"。
 * 剥离顺序：先块注释再行注释（行注释里可能含 /*）。`http://` 这类 URL 由前一个字符不是
 * 冒号来豁免（`[^:]//`）。
 */
function stripComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function scanSources(): SourceFile[] {
	const entries = readdirSync(SRC, { recursive: true, withFileTypes: true });
	const out: SourceFile[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
		const abs = path.join(entry.parentPath, entry.name);
		out.push({
			rel: path.relative(REPO_ROOT, abs).split(path.sep).join("/"),
			text: stripComments(readFileSync(abs, "utf8")),
		});
	}
	return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const SOURCES = scanSources();

/** 某个正则命中的文件集合（每文件新建正则，避免 lastIndex 跨文件残留）。 */
function filesMatching(pattern: string, files: SourceFile[] = SOURCES): string[] {
	const hits: string[] = [];
	for (const file of files) {
		if (new RegExp(pattern).test(file.text)) hits.push(file.rel);
	}
	return hits;
}

describe("guard: W4 传输接线的全域 census（pi-onedev#174）", () => {
	it("扫描域覆盖整棵 src（不是单目录哨兵），且扫描器不会恒真", () => {
		// 地板（只允许增长）：2026-11-11 实测 99 个 .ts（W4 新增 pool/limiter/retry-policy/
		// transport/transport-failure/me-flight）。
		expect(SOURCES.length).toBeGreaterThanOrEqual(95);
		const rels = SOURCES.map((f) => f.rel);
		expect(rels).toContain("src/daemon/pool.ts");
		// 域外同形反证：非 daemon 的文件也在域内（否则"只有一份"可能只是"只扫了一个目录"）。
		expect(rels).toContain("src/client.ts");
		expect(rels).toContain("src/tools/plan.ts");
		expect(filesMatching("noSuchHelperInThisRepo")).toEqual([]);
	});

	it("🔴 src 里没有 setGlobalDispatcher / install( —— 全局 dispatcher 不得被换掉", () => {
		expect(filesMatching("setGlobalDispatcher")).toEqual([]);
		expect(filesMatching("\\binstall\\s*\\(")).toEqual([]);
	});

	it("undici 只被 daemon/pool.ts 引用（import/动态 import/require/export-from 全部算）", () => {
		// 🔴 判据是**说明符解析**，不是 `from "undici"` 文本正则（轮 1 reviewer W-3：
		// `import("undici")` / `require("undici")` / 单引号形态都能逃逸旧判据）。
		expect(filesLoadingPackage("undici", SOURCES)).toEqual(["src/daemon/pool.ts"]);
		expect(filesMatching("undiciFetch\\(")).toEqual(["src/daemon/pool.ts"]);
	});

	it("说明符提取器有鉴别力：三种逃逸形态都命中，同形诱饵不命中（W-3 负控）", () => {
		const escapes = [
			'import("undici");',
			'const u = require("undici");',
			"import { Pool } from 'undici';",
			'import "undici";',
			'export * from "undici";',
			'import type { Dispatcher } from "undici/";',
		];
		// 生产形态是先剥注释再抽说明符（见 `stripComments`），这里照同一顺序判。
		const loadsUndici = (source: string): boolean =>
			[...moduleSpecifiers(stripComments(source))].some((s) => loadsPackage(s, "undici"));
		for (const source of escapes) {
			expect(loadsUndici(source), source).toBe(true);
		}
		// 负控：同形但不加载 undici 的文本一律不许命中（否则判据恒真）。
		for (const source of [
			'import helper from "undici-helper";',
			'const p = "undici";',
			"// import { Pool } from 'undici';",
			'import { x } from "undici2";',
		]) {
			expect(loadsUndici(source), source).toBe(false);
		}
	});

	it("代际回收诊断：唯一生产者 store、唯一生产消费者 runtime（本票新增事实源 census）", () => {
		// 事实源 = `SessionStore` 的 `onDiagnostic`（pool.ts 的 close-error 也归它投递）。
		// D2 消费者枚举（k=2 / m=2 / 缺口 0）：
		//   ① 池 → store：pool.ts 声明 `onEvent`，store 的默认工厂把它转成 onDiagnostic；
		//   ② store → daemon：runtime.ts 在 `new SessionStore({...})` 里把 log 接上去。
		// 缺任何一条，生产路径上的 agent.close() 失败就退回"零诊断"（轮 1 P1-1）。
		expect(filesMatching("this\\.onDiagnostic\\(")).toEqual(["src/sessions/store.ts"]);
		// 提供方：runtime.ts 的对象属性 + store.ts 的字段声明（model.ts 只声明可选的 `onDiagnostic?`）。
		expect(filesMatching("onDiagnostic\\s*:")).toEqual([
			"src/daemon/runtime.ts",
			"src/sessions/store.ts",
		]);
		// 🔴 轮 3 / P1-1：消费者②的**组合形态**必须逐字钉住，而不是"属性名出现过"。
		// 病史（轮 2 reviewer 的原子变异）：回调体换成 `onDiagnostic: () => {},` ⇒ 属性名仍在、
		// TSC 通过、三个可能覆盖到的用例 18/18 全绿 ⇒ "close 失败零诊断"原样回归。
		// 判据 = 字面量组合 + 唯一映射点；映射函数自身的行为由
		// `test/daemon-session-diagnostic.test.ts` 直接调用它来钉（两条缺一不可）。
		const runtime = SOURCES.find((f) => f.rel === "src/daemon/runtime.ts");
		expect(runtime?.text).toContain("onDiagnostic: sessionDiagnostic(log),");
		expect(filesMatching("sessionDiagnostic\\(")).toEqual([
			"src/daemon/diagnostics.ts",
			"src/daemon/runtime.ts",
		]);
		// 池这一端只有"声明 + 转发"两处：onEvent 在 pool.ts 里 emit，在 store.ts 里被接住。
		expect(filesMatching("onEvent")).toEqual(["src/daemon/pool.ts", "src/sessions/store.ts"]);
		// 负控：不存在的名字必须解析成空集（证明上面的相等不是恒真）。
		expect(filesMatching("noSuchDiagnosticSink")).toEqual([]);
	});

	it("池的唯一构造点是 session store，且它把端口注入该代 client", () => {
		// createPool 的定义在 pool.ts；**调用点**只允许一处（每代一份池）。
		// 轮 3 / W-3：这里原本是 fe5bf06 留下的恒等死表达式
		// （`[…].filter(p => p !== "sessions-store-placeholder").concat([…])`），读起来像
		// 「有两个允许值」其实只有一个：直接写出集合，别让读者替过滤器做心算。
		expect(filesMatching("createPool\\(")).toEqual(["src/daemon/pool.ts", "src/sessions/store.ts"]);
		const store = SOURCES.find((f) => f.rel === "src/sessions/store.ts");
		expect(store).toBeDefined();
		// 注入形态：new DirectOneDevClient(account, transport) —— 第二个实参是传输端口。
		expect(store?.text).toMatch(/new DirectOneDevClient\(\{[^)]*\}, transport\)/);
		// Pi 宿主内**没有** Direct 构造点：pi-onedev#175 轮 6 删掉 env 开关后，工厂恒返回 UDS
		// （于是"Pi 侧直连不得带池"升格成"Pi 侧根本没有直连构造"，比原来的实参判据更强）。
		// 池端口只由 daemon 的会话仓库注入，Pi 侧没有任何机会带池。
		const factory = SOURCES.find((f) => f.rel === "src/client-factory.ts");
		expect(factory).toBeDefined();
		expect(factory?.text).not.toMatch(/new DirectOneDevClient[(]/);
		expect(filesMatching("new UdsOneDevClient[(]")).toEqual(["src/client-factory.ts"]);
	});

	it("package.json 精确钉 undici 8.10.2；版本矩阵脚本装同版本并自证", () => {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};
		// 精确钉：range 字符（^ ~ >=）一个都不许有——双实例行为分歧的根源就是"跟随漂移"。
		expect(pkg.dependencies?.undici).toBe("8.10.2");
		const matrix = readFileSync(path.join(REPO_ROOT, "scripts/check-version-matrix.sh"), "utf8");
		expect(matrix).toContain("undici@${UNDICI_PIN}");
		expect(matrix).toContain('UNDICI_PIN="8.10.2"');
		// 层③（真实 src tsc）在沙箱里必须有 undici 可解析，否则两版都会 TS2307 假红。
		expect(matrix).toMatch(/INSTALLED_UNDICI.*package\.json/);
	});
});

// ---------------------------------------------------------------------------
// 运行时事实：池跑起来之后，宿主的全局 dispatcher / fetch 必须原样不动
// ---------------------------------------------------------------------------
const pools: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
	await Promise.all(pools.splice(0).map((p) => p.close()));
});

describe("guard: 池不得改写宿主全局（裁决 A 必要不充分红线的补足）", () => {
	it("创建池 + 发一次请求后，getGlobalDispatcher() 与 globalThis.fetch 身份不变", async () => {
		const http = await import("node:http");
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

		const dispatcherBefore = getGlobalDispatcher();
		const fetchBefore = globalThis.fetch;
		// 这三个导出必须存在但**不得被本仓调用**（存在性证明 census 检查的不是笔误）。
		expect(typeof setGlobalDispatcher).toBe("function");
		expect(typeof install).toBe("function");
		expect(typeof EnvHttpProxyAgent).toBe("function");
		expect(typeof undiciFetch).toBe("function");

		const pool = createPool({ env: {} });
		pools.push(pool);
		const res = await pool.fetch(`${base}/x`);
		await res.text();
		expect(res.status).toBe(200);

		expect(getGlobalDispatcher()).toBe(dispatcherBefore);
		expect(globalThis.fetch).toBe(fetchBefore);
		await new Promise<void>((r) => server.close(() => r()));
	});
});
