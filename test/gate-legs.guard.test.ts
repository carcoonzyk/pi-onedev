/**
 * 守卫：`scripts/gate.sh` 的**腿接线**（pi-onedev#45；reviewer F4 的补充要求）。
 *
 * ---------------------------------------------------------------------------
 * 焊死的契约：默认入口里定义的腿 = 真实执行时逐条派发的命令
 * ---------------------------------------------------------------------------
 * 本仓的"门禁"不等于 `npm run gate` 这一行字符串——只有**被真正执行的**腿才算门禁。
 * 上一轮（pi-tokenrhythm#12）踩过的坑就是"腿被定义了却没有任何入口调用它"，那条腿一次都
 * 不会跑，而它恰是唯一有鉴别力的面。
 *
 * ## 判据纪律：真实执行，不是文本 grep
 * 本文件**不放行文本包含型判据**（`grep gate.sh` 看有没有某行——改个变量名就失效，
 * 正是本仓反复打回的形态）。做法：把一个**假 `npm`** 放到 PATH 最前面，让
 * `gate.sh` 的每条腿真的被派发，假 `npm` 只把 `"$*"` 记进日志再 `exit 0`。
 * 于是"腿是否接线"变成**可观察的进程行为**：日志里没有的腿 = 没跑的腿。
 *
 * 正反双向（防空跑/防恒红）：
 *   - 正向：7 条腿的命令**按序**全部出现在日志里，且 gate 自身判 `ALL GREEN`；
 *   - 反向：让假 `npm` 在指定腿上返回非 0 ⇒ gate 必须 exit≠0 且判 `HAS RED`
 *     （证明这套接线观测不是"永远绿"）。
 *
 * 新增腿的纪律：加 `LEGS` 条目 **必须**同时加 `package.json` 脚本 **和** 下面的
 * `REQUIRED_LEGS`，否则本守卫判红（腿数/顺序不匹配）。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE = path.join(REPO_ROOT, "scripts/gate.sh");
const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
	scripts: Record<string, string>;
};

/** 必须真实派发的腿（顺序即执行序）。改 `gate.sh` 的 LEGS 必须同步这里。 */
const REQUIRED_LEGS = [
	"build",
	"check",
	"check:file-size",
	"test",
	"check:deep",
	"check:version-window",
	"check:version-matrix",
];

/** `spawnSync("bash", …)` 用子进程 PATH 解析可执行文件；先把绝对路径钉死。 */
const BASH = (() => {
	const r = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" });
	return r.stdout.trim() || "/bin/bash";
})();

const sandbox = mkdtempSync(path.join(tmpdir(), "pi-onedev-gatellegs-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const fakeBin = path.join(sandbox, "bin");
const npmLog = path.join(sandbox, "npm.log");
mkdirSync(fakeBin, { recursive: true });
writeFileSync(
	path.join(fakeBin, "npm"),
	[
		"#!/bin/sh",
		'echo "$*" >> "$PI_FAKE_NPM_LOG"',
		'if [ -n "$PI_FAKE_NPM_FAIL" ] && [ "$*" = "$PI_FAKE_NPM_FAIL" ]; then exit 7; fi',
		"exit 0",
		"",
	].join("\n"),
	{ mode: 0o755 }
);
chmodSync(path.join(fakeBin, "npm"), 0o755);
writeFileSync(npmLog, "");

/** 真跑一次 gate.sh（腿被假 npm 短路），返回 { status, out, dispatched }。 */
function probeGate(failLeg?: string) {
	// 每次探测前清空日志：否则上一轮的派发记录会串进本轮（曾把反证用例判成假红）。
	writeFileSync(npmLog, "");
	const r = spawnSync(BASH, [GATE], {
		encoding: "utf8",
		timeout: 120_000,
		env: {
			...process.env,
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			PI_FAKE_NPM_LOG: npmLog,
			PI_FAKE_NPM_FAIL: failLeg ?? "",
		},
	});
	return {
		status: r.status,
		out: `${r.stdout}${r.stderr}`,
		dispatched: readFileSync(npmLog, "utf8")
			.split("\n")
			.filter((l) => l.length > 0),
	};
}

describe("guard: gate.sh 腿接线（pi-onedev#45）", () => {
	it("7 条腿的命令按序全部被真实派发（腿被定义但不被执行 ⇒ 红）", () => {
		const r = probeGate();
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("GATE: ALL GREEN");
		expect(r.dispatched).toEqual(REQUIRED_LEGS.map((leg) => `run ${leg}`));
	});

	it("🔴 反证：任一腿判红时 gate 必须 exit≠0 且判 HAS RED（证明上条不是恒绿）", () => {
		const r = probeGate("run test");
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("GATE: HAS RED");
		// 首错即停：出错的腿真跑了，其后的腿被标 skipped（不再执行）。
		expect(r.dispatched).toContain("run test");
		expect(r.dispatched).not.toContain("run check:deep");
	});

	it("每条腿在 package.json 里都有对应脚本（悬空腿名 ⇒ 门禁跑到即报错）", () => {
		for (const leg of REQUIRED_LEGS) {
			expect(pkg.scripts[leg], `package.json 缺少脚本 ${leg}`).toBeTypeOf("string");
		}
		expect(new Set(REQUIRED_LEGS).size).toBe(REQUIRED_LEGS.length);
	});
});
