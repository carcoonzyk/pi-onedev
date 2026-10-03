/**
 * 守卫：模块尺寸门禁 `scripts/check-file-size.mjs` 的**三档阈值与防空集恒真**
 * （pi-onedev#45；reviewer F4 变异 M7 / M7b）。
 *
 * 判据纪律：断言打在**真实进程的退出码**上（`spawnSync` 跑真 node 真脚本），不做文本命中，
 * 与 `test/node-preflight.guard.test.ts` 同款。合成夹具用 `--root` 注入到临时目录，
 * **不碰真实 `src/`**（真实 src 的当前绿色由本文件最后一条"真实扫描面必须绿"负责，
 * 那条是恒真防护：证明脚本不是恒红）。
 *
 * 为什么尺寸红线必须是机器可执行的：#45 立项理由就是 800 硬红线，拆完不装门禁 ⇒
 * 同类复发（把任一 src 文件灌到 837 行）CI 全绿合入。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts/check-file-size.mjs");

/** 合成夹具根目录（用例内自建自清）。 */
const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** 建一个含指定行数 `.ts` 文件的扫描面，返回该目录。 */
function fixture(files: Record<string, number>): string {
	const root = mkdtempSync(path.join(tmpdir(), "pi-onedev-size-"));
	fixtures.push(root);
	for (const [name, lines] of Object.entries(files)) {
		const full = path.join(root, name);
		mkdirSync(path.dirname(full), { recursive: true });
		writeFileSync(
			full,
			`${Array.from({ length: lines }, (_, i) => `const x${i} = ${i};`).join("\n")}\n`
		);
	}
	return root;
}

function run(args: string[]) {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("guard: src 模块尺寸门禁三档阈值（pi-onedev#45）", () => {
	it("全合规（287 行等）→ exit 0（证明不是恒红）", () => {
		const root = fixture({ "ok.ts": 287, "sub/also-ok.ts": 300 });
		const r = run(["--root", root]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("SIZE: GREEN");
	});

	it("301~500 → 仅 warn，仍 exit 0（目标档：提示不阻断）", () => {
		const root = fixture({ "warn.ts": 320 });
		const r = run(["--root", root]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("warn.ts 320 行");
		expect(r.out).toContain("SIZE: GREEN");
	});

	it("🔴 M7：517 行越硬线 500 → exit 1 且带 HAS RED 判词", () => {
		const root = fixture({ "big.ts": 517 });
		const r = run(["--root", root]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("SIZE: HAS RED");
		expect(r.out).not.toContain("SIZE: GREEN");
	});

	it("🔴 M7b：837 行越熔断线 800 → exit 2 且带 ABSOLUTE RED 判词（不与普通 red 混同）", () => {
		const root = fixture({ "huge.ts": 837 });
		const r = run(["--root", root]);
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SIZE: ABSOLUTE RED");
	});

	it("🔴 防空集恒真：扫描面 0 个 .ts → exit 3（扫不到 ≠ 合规）", () => {
		const root = fixture({});
		const r = run(["--root", root]);
		expect(r.status, r.out).toBe(3);
		expect(r.out).toContain("SIZE: NO SOURCES");
	});

	it("🔴 用法错判红：未知参数 / 阈值非递增 / 阈值非正整数 一律 exit 3", () => {
		const root = fixture({ "ok.ts": 10 });
		for (const args of [
			["--root", root, "--bogus"],
			["--root", root, "--warn", "600"],
			["--root", root, "--red", "0"],
		]) {
			expect(run(args).status, `args=${JSON.stringify(args)}`).toBe(3);
		}
	});

	it("真实扫描面（仓库 src/）必须绿——gate 腿跑的正是这一条", () => {
		const r = run([]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("SIZE: GREEN");
	});
});
