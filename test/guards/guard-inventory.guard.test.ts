/**
 * 守卫：门禁自护前置 `scripts/check-guard-inventory.mjs`（pi-onedev#46 F4）。
 *
 * ---------------------------------------------------------------------------
 * 这条守卫盯的是「守卫被连根拔」（#45 r2 实测：删守卫 + 采集器 + golden 再叠变异 ⇒ gate=0）
 * ---------------------------------------------------------------------------
 * 守卫被删掉以后，它的断言自然消失，门禁全绿——所以"守卫还在不在场"必须由门禁入口
 * 自己回答（`scripts/gate.sh` 的前置调用 + 本文件的判据）。判据三层：
 *   ① 存在且非空（删掉 / 掏空 ⇒ 红，点名文件）；
 *   ② 语法树里真有 `describe` 且**其内**有 `it`/`test`（AST 判据 —— 注释里写一句
 *      `it("x")` 不算，字符串里拼一段也不算）；
 *   ③ 数量地板（只允许增长）。
 *
 * 判据纪律：全部打在**真实进程的退出码 + 点名的文件名**上（`spawnSync` 跑真 node 真脚本），
 * 没有一条是"读源码 `toContain`"。合成夹具用 `--root/--carriers/--min` 注入临时目录，
 * **不碰真实 test/**（真实扫描面的绿色由第 ① 条用例负责，它同时是"不是恒红"的证明）。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
	DEFAULT_CARRIERS,
	MIN_GUARD_FILES,
	REPO_ROOT,
	checkGuardInventory,
} from "../../scripts/check-guard-inventory.mjs";

const SCRIPT = path.join(REPO_ROOT, "scripts/check-guard-inventory.mjs");

/** 一条"结构合法"的守卫文件内容（真 describe + 真 it）。 */
const REAL_GUARD = [
	'import { describe, expect, it } from "vitest";',
	'describe("fake guard", () => {',
	'\tit("works", () => {',
	"\t\texpect(1).toBe(1);",
	"\t});",
	"});",
	"",
].join("\n");

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** 建一个合成域：`files` 是 `<相对路径> → 内容`，返回根目录。 */
function fixture(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "pi-onedev-inventory-"));
	fixtures.push(root);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(root, rel);
		mkdirSync(path.dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
	return root;
}

function run(args: string[]) {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("guard: 守卫清点前置（pi-onedev#46 F4）", () => {
	it("结构化事实（import 直读，不靠解析 stdout）：域=git、数量 ≥ 地板、承载清单非空", () => {
		const res = checkGuardInventory({
			root: REPO_ROOT,
			min: MIN_GUARD_FILES,
			carriers: DEFAULT_CARRIERS,
		});
		expect(res.code, res.problems.join("; ")).toBe(0);
		// git 可用 ⇒ 走跟踪表域（能发现"从工作区删除但仍被跟踪"）。
		expect(res.origin).toBe("git");
		expect(res.guards.length).toBeGreaterThanOrEqual(res.min);
		// 默认承载清单非空且含 F3 的采集器 + golden。
		expect(res.carriers.length).toBeGreaterThanOrEqual(2);
		expect(res.carriers).toContain("test/support/tool-surface-golden.json");
		// 域 A 是**全域**：`test/guards/` 与根级守卫都要在（不是只扫一个目录）。
		expect(res.guards.filter((g) => g.startsWith("test/guards/")).length).toBeGreaterThanOrEqual(
			18
		);
		expect(res.guards).toContain("test/gate-legs.guard.test.ts");
		expect(res.guards).toContain("test/toolkit-guard.test.ts");
	});

	it("真实仓：默认参数必须绿，且域/数量/地板自陈可核对（证明不是恒红）", () => {
		const r = run([]);
		expect(r.status, r.out).toBe(0);
		const m = /GUARD INVENTORY: GREEN \((\d+) 守卫 \/ (\d+) 承载，域=(\w+)，地板=(\d+)\)/.exec(
			r.out
		);
		expect(m, `缺少结构化绿色摘要行：${r.out}`).not.toBeNull();
		const [, guards, carriers, origin, floor] = m as RegExpExecArray;
		expect(Number(guards)).toBeGreaterThanOrEqual(Number(floor));
		// 默认承载清单非空（否则 F3 的采集器/golden 被删也没人管）。
		expect(Number(carriers)).toBeGreaterThanOrEqual(2);
		// 仓库里 git 可用 ⇒ 走跟踪表域（能发现"从工作区删除但 git 仍跟踪"）。
		expect(origin).toBe("git");
	});

	it("合成域：2 个结构合法守卫 + 地板 2 ⇒ exit 0（fs 退化域同样可用）", () => {
		const root = fixture({
			"test/guards/a.guard.test.ts": REAL_GUARD,
			"test/guards/deep/b.guard.test.ts": REAL_GUARD,
		});
		const r = run(["--root", root, "--min", "2", "--carriers", ""]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("GUARD INVENTORY: GREEN");
		expect(r.out).toContain("域=fs");
	});

	it("🔴 空壳守卫（只有 describe、没有 it）必须判红并点名文件", () => {
		const root = fixture({
			"test/guards/shell.guard.test.ts":
				'import { describe } from "vitest";\ndescribe("x", () => {});\n',
		});
		const r = run(["--root", root, "--min", "1", "--carriers", ""]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("HAS RED");
		expect(r.out).toContain("test/guards/shell.guard.test.ts");
		expect(r.out).toContain("describe 里没有一条 it/test");
	});

	it("🔴 空文件守卫（掏空但没删）必须判红并点名文件", () => {
		const root = fixture({ "test/guards/emptied.guard.test.ts": "\n\n" });
		const r = run(["--root", root, "--min", "1", "--carriers", ""]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("test/guards/emptied.guard.test.ts: 空文件");
	});

	it("🔴 AST 判据不是文本命中：注释/字符串里写 it(...) 但无真调用 ⇒ 仍判红", () => {
		const root = fixture({
			"test/guards/prose.guard.test.ts": [
				'// 这里写着 it("假断言", () => {}) —— 只是注释',
				'export const prose = \'describe("x", () => { it("y", () => {}) })\';',
				"",
			].join("\n"),
		});
		const r = run(["--root", root, "--min", "1", "--carriers", ""]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("test/guards/prose.guard.test.ts: 语法树里没有 describe 块");
	});

	it("🔴 默认承载清单被强制：只差 golden 快照就必须判红并点名它", () => {
		const root = fixture({
			"test/guards/a.guard.test.ts": REAL_GUARD,
			"test/support/tool-surface-snapshot.ts": [
				"export function collect(): number {",
				"\treturn 1;",
				"}",
				"",
			].join("\n"),
		});
		const r = run(["--root", root, "--min", "1"]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("test/support/tool-surface-golden.json: 缺失");
	});

	it("🔴 地板：守卫数量掉到地板以下必须判红（删守卫的兜底判据）", () => {
		const root = fixture({ "test/guards/a.guard.test.ts": REAL_GUARD });
		const r = run(["--root", root, "--min", "2", "--carriers", ""]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("守卫数量 1 < 地板 2");
	});

	it("🔴 空域（一个守卫都扫不到）⇒ exit 3 且判 NO GUARDS（防空集恒真）", () => {
		const root = fixture({ "test/unit/whatever.test.ts": REAL_GUARD });
		const r = run(["--root", root, "--min", "0", "--carriers", ""]);
		expect(r.status, r.out).toBe(3);
		expect(r.out).toContain("GUARD INVENTORY: NO GUARDS");
	});

	it("🔴 用法错（未知参数 / --min 非法）⇒ exit 3", () => {
		const root = fixture({ "test/guards/a.guard.test.ts": REAL_GUARD });
		expect(run(["--root", root, "--bogus"]).status).toBe(3);
		expect(run(["--root", root, "--min", "-1"]).status).toBe(3);
	});
});
