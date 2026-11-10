/**
 * 守卫：Direct 构造的**运行时结算**（pi-onedev#175 轮 7；替换 r3–r6 的静态 census）。
 *
 * ---------------------------------------------------------------------------
 * 病史：五次同类逃逸，根因都是"判据落在拼写上"
 * ---------------------------------------------------------------------------
 * 轮 3/4/5/6 用 AST 找 `new DirectOneDevClient(`、找 import 说明符、做白名单双向对账。
 * reviewer 每轮换一种**等价拼写**：别名 import、`import * as m` + 属性访问、元素访问、
 * `require` 解构、被生产代码间接构造……判据由写法决定，就永远有下一种写法
 * （`P1:direct-construction-census-spelling-escape`，第 5 次）。
 *
 * 轮 7 换事实源：不再扫源码，而是**数构造函数真的被执行了几次**
 * （`src/runtime/direct-construction-census.ts`）。任何形态的构造都要执行构造函数，
 * 于是拼写不再是一个可逃逸的维度；结算点在 `test/setup.ts` 的 `afterEach`。
 *
 * ---------------------------------------------------------------------------
 * 三条判据（全部发生在真进程里，不是"源码里出现某个字符串"）
 * ---------------------------------------------------------------------------
 *  1. **纯判据**：`judgeDirectConstruction` —— 白名单放行 / 非白名单 count=1 点名文件与次数
 *     / count=0 放行 / 路径必须精确命中（近邻路径不算）；
 *  2. **等价拼写**：别名 import、`import * as` + 属性访问、动态 import + 元素访问三条探针
 *     各自在**真子进程**里构造 ⇒ vitest 退出码必须非 0 且点名该文件。这三条**不需要**守卫
 *     识别它们的写法（这正是关键：判据不认识拼写，也就无拼写可绕）；
 *  3. **负控**：零构造探针 ⇒ 退出码 0（防"装置恒红"把上面三条假红当证据）。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原；日志见证据目录）：
 *   - 删掉 `test/setup.ts` 的 afterEach 结算 ⇒ 三条拼写探针全部退出 0 ⇒ 用例 2 红；
 *   - 把构造函数里的 `noteDirectConstruction()` 删掉（计数不增）⇒ 同上红；
 *   - 把判据的 `in whitelist` 改成恒真 ⇒ 用例 1 的非白名单用例红。
 *
 * 白名单的**事实源**是 `test/support/transport-whitelists.ts` 的 `EXPLICIT_DIRECT_FILES`
 * （传输适配器 / 差分 / 故障注入；业务用例与注册面一律不得进入）。
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { judgeDirectConstruction, testRelPath } from "../support/direct-construction-judge.js";
import { EXPLICIT_DIRECT_FILES } from "../support/transport-whitelists.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VITEST = path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs");
const PROBE_CONFIG = path.join(
	REPO_ROOT,
	"test/fixtures/direct-construction/vitest.probe.config.ts"
);
const PROBE_DIR = "test/fixtures/direct-construction";

/**
 * 在真子进程里跑探针（`node node_modules/vitest/vitest.mjs run --config …`）。
 *
 * 清掉继承来的 `VITEST*` 环境：父进程是 vitest 的 worker，把这些变量漏给子 vitest 会让
 * 它以为自己是某个既有 pool 的一员。退出码与输出才是判据，不抛错。
 */
function runProbes(files: string[]): { status: number | null; output: string } {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("VITEST")) continue;
		if (value === undefined) continue;
		env[key] = value;
	}
	const r = spawnSync(process.execPath, [VITEST, "run", "--config", PROBE_CONFIG, ...files], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env,
	});
	return { status: r.status, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

describe("guard: Direct 构造的运行时结算（pi-onedev#175 轮 7）", () => {
	it("纯判据：白名单放行 / 非白名单点名文件与次数 / 零次放行", () => {
		const adapter = "test/uds-isomorphism.test.ts";
		expect(adapter in EXPLICIT_DIRECT_FILES, "白名单里必须真有这条适配器用例").toBe(true);

		// ① 白名单文件构造过多少次都放行（差分/适配器本来就要同时持有两个实现）。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, adapter),
				count: 3,
				whitelist: EXPLICIT_DIRECT_FILES,
			})
		).toEqual({ ok: true, file: adapter, count: 3 });

		// ② 零构造：非白名单也放行（绝大多数业务用例就该走这条）。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, "test/ready.test.ts"),
				count: 0,
				whitelist: EXPLICIT_DIRECT_FILES,
			})
		).toEqual({ ok: true, file: "test/ready.test.ts", count: 0 });

		// ③ 非白名单且构造过 ⇒ 必须失败，且**点名文件与次数**。
		const verdict = judgeDirectConstruction({
			testPath: path.join(REPO_ROOT, "test/ready.test.ts"),
			count: 1,
			whitelist: EXPLICIT_DIRECT_FILES,
		});
		expect(verdict.ok).toBe(false);
		if (verdict.ok) throw new Error("unreachable");
		expect(verdict.message).toContain("test/ready.test.ts");
		expect(verdict.message).toContain("1 次");

		// ④ 路径必须精确命中：近邻/后缀路径不得借白名单放行。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, "test/uds-isomorphism.test.ts.bak"),
				count: 1,
				whitelist: EXPLICIT_DIRECT_FILES,
			}).ok
		).toBe(false);
		expect(
			judgeDirectConstruction({
				testPath: "/repo/test/guards/uds-isomorphism.test.ts",
				count: 1,
				whitelist: EXPLICIT_DIRECT_FILES,
			}).ok
		).toBe(false);

		// ⑤ testPath 归一化：src / dist 两种布局、反斜杠都能落到同一仓库相对路径。
		expect(testRelPath("/a/b/test/ready.test.ts")).toBe("test/ready.test.ts");
		expect(testRelPath("C:\\repo\\test\\ready.test.ts")).toBe("test/ready.test.ts");
		expect(testRelPath("<no-test-path>")).toBe("<no-test-path>");
	});

	it(
		"等价拼写被拦：别名 import / import * as / 动态 import 各一条探针，退出码非 0 且点名文件",
		{ timeout: 120_000 },
		async () => {
			const probes = [
				`${PROBE_DIR}/alias-import.probe.ts`,
				`${PROBE_DIR}/namespace-import.probe.ts`,
				`${PROBE_DIR}/dynamic-import.probe.ts`,
			];
			const r = runProbes(probes.map((p) => path.basename(p)));
			expect(
				r.status,
				`三条构造探针必须让 vitest 退出码非 0（实际 ${String(r.status)}）\n${r.output}`
			).not.toBe(0);
			// 每个探针都被**单独点名**（不是"整份文件里有一条失败"就算数）。
			for (const probe of probes) {
				expect(r.output, `结算没有点名 ${probe}\n${r.output}`).toContain(probe);
			}
			expect(r.output).toContain("共 1 次");
		}
	);

	it("负控：零构造探针退出码 0（装置不是恒红）", { timeout: 120_000 }, async () => {
		const r = runProbes(["allow-none.probe.ts"]);
		expect(r.status, `零构造探针必须绿（实际 ${String(r.status)}）\n${r.output}`).toBe(0);
		expect(r.output).toContain("1 passed");
	});
});
