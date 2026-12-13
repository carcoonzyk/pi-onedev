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
 *   - 正向：8 条腿的命令**按序**全部出现在日志里，汇总表逐腿记 `0`，且 gate 自身判
 *     `ALL GREEN`；
 *   - 反向：让假 `npm` 在**每一条**腿上各自返回非 0（8 条腿全遍历）⇒ 该腿的失败必须
 *     传播：gate exit≠0、判 `HAS RED`、**汇总表该腿记非零退出码**、且其后的腿不再派发
 *     （首错即停）。
 *
 * ## 为什么反向要遍历全部腿、还要看汇总表（pi-onedev#46 F2 / F1）
 * 只测一条腿（原 `run test`）时，其余腿「失败必须传播」无判据。更要命的是：
 * 单条腿的失败能否传播，正是「腿被阉割」的唯一可观测面 ——
 * `npm run X || true` / `npm run X; true` / `{ npm run X || true; }` 都不会改变
 * 假 `npm` 看到的参数（日志看起来完全正常），它们只让 `eval` 的退出码恒为 0。
 * 于是判据必须是**注入失败后看传播**：
 *   - 汇总表该腿记 `0` ⇒ 失败被吞（`|| true` 家族）；
 *   - 后续腿仍被派发 ⇒ 首错即停失效（同上）；
 *   - gate exit 0 / 不判 `HAS RED` ⇒ 聚合判词被绕过（`echo 0` 家族）。
 * 三者同时钉死，任一条腿被阉割都会**点名该腿**判红。
 *
 * ## 另一层：门禁自护前置（pi-onedev#46 F4）
 * 正向用上还断言 gate 输出里出现 `GUARD INVENTORY: GREEN` —— 证明 `scripts/gate.sh`
 * 真的调用了守卫清点前置（见 `scripts/check-guard-inventory.mjs`）。把该前置从 gate 里
 * 删掉，本条即红。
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
	"lint:surface",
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

/**
 * 从 gate 的「门禁汇总」表里解析逐腿退出码（`  <name>   <code>`）。
 * 找不到汇总段 ⇒ 空对象（缺行本身就是缺陷，由调用方的断言点名）。
 */
function summaryCodes(out: string): Record<string, string> {
	const start = out.indexOf("门禁汇总");
	if (start < 0) return {};
	const codes: Record<string, string> = {};
	for (const line of out.slice(start).split("\n")) {
		const m = /^\s+(\S+)\s+(0|[1-9]\d*|skipped)\s*$/.exec(line);
		if (m?.[1]) codes[m[1]] = m[2];
	}
	return codes;
}

describe("guard: gate.sh 腿接线（pi-onedev#45 / #46）", () => {
	it("8 条腿的命令按序全部被真实派发（腿被定义但不被执行 ⇒ 红）", () => {
		const r = probeGate();
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("GATE: ALL GREEN");
		expect(r.dispatched).toEqual(REQUIRED_LEGS.map((leg) => `run ${leg}`));
		// 汇总表逐腿记 0（不多不少：多出的腿 = 没登记到 REQUIRED_LEGS 的野腿）。
		expect(summaryCodes(r.out)).toEqual(Object.fromEntries(REQUIRED_LEGS.map((leg) => [leg, "0"])));
		// 门禁自护前置真的被 gate 调用（pi-onedev#46 F4）。
		expect(r.out).toContain("GUARD INVENTORY: GREEN");
	});

	// 🔴 超时预算是**负载预算**，不是语义边界（pi-onedev#172 轮 3）。
	//
	// 本条在**一次 `it`** 里 spawn `gate.sh` 7 次（每条腿一次注入），单跑约 3.4s；它第一次
	// 合入时正赶上 `test` 腿 83 files / 769 tests 的并行负载，于是 3/3 次被 vitest 的默认
	// 5000ms 判成 `Test timed out in 5000ms` —— 门禁因此非确定（单文件复跑 1× PASS）。
	// 判别力来自「7 条腿逐条注入 + 汇总表逐腿退出码 + 首错即停」，不来自它跑得多快：
	// 用例数量增长（本仓正单向增长）不该让它假红。
	//
	// 预算推导（轮 4 / W-2）：轮 3 的 60s 相对观测上界余量过大，会掩盖"gate.sh 变慢"的回归信号。
	//   - 上界观测值：全量门禁并行负载下一次实测 **10017ms**（本条自身 8641ms），见
	//     r3 证据 `gate-r3-run4.log:162` / `:164`；同轮另一次 6139ms / 5445ms
	//     （`gate-r3-run3.log:149` / `:151`）。两次都远高于单跑约 3.4s —— 差距来自门禁的
	//     并行负载，不是用例本身变慢。
	//   - 余量倍数：20s / 10.017s ≈ **2.0×**。观测值已经是「最坏一次」，2.0× 足够吸收并行抖动，
	//     而对 5s→20s 之间的回归仍敏感；旧的 60s ≈ 6.0× 会把这类回归吃成绿。
	//   - 不改变任何断言语义；子进程自己另有 120s 预算（两层都只是预算，不是判据）。
	it(
		"🔴 反证 · 8 条腿逐条注入失败，每条都必须传播（腿被 `|| true` 阉割 ⇒ 红）",
		{ timeout: 25_000 },
		() => {
			// 逐腿收集问题而不是首错即抛：一次跑完全部腿，让缺陷清单完整可读。
			const problems: string[] = [];
			for (const [i, leg] of REQUIRED_LEGS.entries()) {
				const r = probeGate(`run ${leg}`);
				const codes = summaryCodes(r.out);
				if (r.status === 0) problems.push(`${leg}: 该腿判红却 gate exit 0（失败被吞掉）`);
				if (!r.out.includes("GATE: HAS RED")) problems.push(`${leg}: 未打印 GATE: HAS RED`);
				if (codes[leg] !== undefined && codes[leg] === "0")
					problems.push(`${leg}: 汇总表记 0（腿自身已失败 ⇒ || true 家族把退出码吃掉了）`);
				if (codes[leg] === undefined) problems.push(`${leg}: 汇总表缺少该腿的退出码行`);
				// 首错即停：该腿之后一条都不许派发（`|| true` 会让后续腿照跑）。
				const expected = REQUIRED_LEGS.slice(0, i + 1).map((l) => `run ${l}`);
				if (r.dispatched.join(",") !== expected.join(","))
					problems.push(
						`${leg}: 首错即停失效（实际派发 ${JSON.stringify(r.dispatched)}，期望 ${JSON.stringify(expected)}）`
					);
			}
			expect(problems, `腿失败传播缺陷：\n${problems.join("\n")}`).toEqual([]);
		}
	);

	it("每条腿在 package.json 里都有对应脚本（悬空腿名 ⇒ 门禁跑到即报错）", () => {
		for (const leg of REQUIRED_LEGS) {
			expect(pkg.scripts[leg], `package.json 缺少脚本 ${leg}`).toBeTypeOf("string");
		}
		expect(new Set(REQUIRED_LEGS).size).toBe(REQUIRED_LEGS.length);
	});
});
