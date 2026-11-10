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
		expect(rels).toContain("src/tools/act.ts");
		expect(filesMatching("noSuchHelperInThisRepo")).toEqual([]);
	});

	it("🔴 src 里没有 setGlobalDispatcher / install( —— 全局 dispatcher 不得被换掉", () => {
		expect(filesMatching("setGlobalDispatcher")).toEqual([]);
		expect(filesMatching("\\binstall\\s*\\(")).toEqual([]);
	});

	it("undici 只被 daemon/pool.ts 引用（Direct 路径不加载传输库）", () => {
		expect(filesMatching('from "undici"')).toEqual(["src/daemon/pool.ts"]);
		expect(filesMatching("undiciFetch\\(")).toEqual(["src/daemon/pool.ts"]);
	});

	it("池的唯一构造点是 session store，且它把端口注入该代 client", () => {
		// createPool 的定义在 pool.ts；**调用点**只允许一处（每代一份池）。
		expect(filesMatching("createPool\\(")).toEqual(
			["src/daemon/pool.ts", "sessions-store-placeholder"]
				.filter((p) => p !== "sessions-store-placeholder")
				.concat(["src/sessions/store.ts"])
				.sort()
		);
		const store = SOURCES.find((f) => f.rel === "src/sessions/store.ts");
		expect(store).toBeDefined();
		// 注入形态：new DirectOneDevClient(account, transport) —— 第二个实参是传输端口。
		expect(store?.text).toMatch(/new DirectOneDevClient\(\{[^)]*\}, transport\)/);
		// Direct 路径（Pi 宿主内）**不传**传输端口：宿主全局 fetch 维持现状。
		const toolRuntime = SOURCES.find((f) => f.rel === "src/tool-runtime.ts");
		expect(toolRuntime?.text).toMatch(/new DirectOneDevClient\(acc\)/);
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
