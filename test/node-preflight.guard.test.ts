/**
 * 守卫：开发期 Node 前置自检的 fail-open 带（pi-onedev#43）。
 *
 * ## 为什么需要这个文件
 *
 * 常见实现写成：
 *
 * ```sh
 * [ "$major" -gt 22 ] && return 0        # ← 任何 major>22 一律 OK
 * [ "$major" -eq 22 ] && [ "$minor" -ge 18 ] && return 0
 * ```
 *
 * 而 Node 原生 `.ts` 类型剥离默认开启的版本是 **22.18 与 23.6 两个独立起点**
 * ⇒ **Node 23.0–23.5 会被判"类型剥离可用"**，与脚本头注里的双起点直接矛盾。
 *
 * 该分支在本机（Node 24）**永远走不到**，所以本守卫把判定抽成可注入版本号的独立
 * 单元 `scripts/lib/node-preflight.sh`，并**真的执行它**逐条驱动。这正是本图反复
 * 强调的："交付未验证的自动分支"本身就是一种交付缺陷。
 *
 * ## 判据纪律
 * 断言打在**真实进程的退出码**上（`spawnSync` 跑真 bash 真脚本），不做文本命中。
 * 接线（gate 真的会跑这一腿）由**默认入口全量日志**中的 `PREFLIGHT:` 摘要行证明，
 * 而不是靠 grep gate.sh 源码——后者正是本图禁止的文本包含型判据。
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFLIGHT = path.join(REPO_ROOT, "scripts/lib/node-preflight.sh");

/** 解析 bash 的**绝对路径**：`spawnSync("bash", …)` 用子进程 PATH 解析可执行文件，
 *  而下面「node 缺失」那条负控恰恰要把 PATH 清空 ⇒ 必须先钉死绝对路径。 */
const BASH = (() => {
	const r = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" });
	return r.stdout.trim() || "/bin/bash";
})();

/** 真的跑一次前置自检，返回退出码。 */
function probe(version?: string) {
	const argv = version === undefined ? ["--check"] : ["--check", version];
	const r = spawnSync(BASH, [PREFLIGHT, ...argv], { encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("开发期 Node 前置自检：23.0–23.5 fail-open 带必须判红（双起点 22.18 / 23.6）", () => {
	const MUST_REJECT = ["23.0.0", "23.0.9", "23.1.0", "23.3.1", "23.5.0", "23.5.9"];
	for (const v of MUST_REJECT) {
		it(`Node ${v} → exit≠0（原生 TS 剥离尚未默认开启）`, () => {
			const r = probe(v);
			expect(r.status, `Node ${v} 被误判为可用（fail-open 带未修掉）`).not.toBe(0);
		});
	}

	const MUST_ACCEPT = ["22.18.0", "22.20.1", "23.6.0", "23.9.4", "24.18.0", "25.0.0"];
	for (const v of MUST_ACCEPT) {
		it(`Node ${v} → exit 0（双起点之上）`, () => {
			expect(probe(v).status, `Node ${v} 被误判为不可用（过严）`).toBe(0);
		});
	}

	it("22.17.0 及以下判红（22.x 的起点是 22.18，不是 22.0）", () => {
		for (const v of ["22.0.0", "22.6.1", "22.17.0"]) {
			expect(probe(v).status, `Node ${v} 被误判为可用`).not.toBe(0);
		}
	});

	it("更早的 major（20/21）判红（不因为 major 太小就放行）", () => {
		for (const v of ["20.11.0", "21.7.3"]) {
			expect(probe(v).status, `Node ${v} 被误判为可用`).not.toBe(0);
		}
	});

	it("🔴 防 fail-open：node 缺失 / 输入不可解析 一律判红，不得 [-n] 短路放行", () => {
		const r = spawnSync(BASH, [PREFLIGHT, "--check"], {
			encoding: "utf8",
			env: { PATH: "/nonexistent-dir-for-guard" },
		});
		expect(r.status, "node 缺失时 fail-open 放行了").not.toBe(0);
		for (const junk of ["", "abc", "1", "23.x.0"]) {
			expect(probe(junk).status, `垃圾输入 '${junk}' 被放行`).not.toBe(0);
		}
	});

	it("不传版本号时读当前 node（本机 ≥ 双起点 ⇒ 必须绿，证明不是恒红）", () => {
		expect(probe().status, "当前 node 被误判为不可用（过严）").toBe(0);
	});
});
