/**
 * 守卫：业务回归的 Direct 构造结算（pi-onedev#175 轮 7 立项，轮 8 收窄）。
 *
 * ---------------------------------------------------------------------------
 * 病史（一句话版）
 * ---------------------------------------------------------------------------
 * 轮 3–6 的判据都在测试源码里找**构造写法**（AST 扫 `new DirectOneDevClient(`、扫 import
 * 说明符、做白名单双向对账），reviewer 每轮换一种等价拼写就绕过。轮 7 把事实源下移到
 * **构造函数运行时计数**，拼写不再是可逃逸的维度 —— 但它给 daemon 会话开了一个豁免：
 * 按**立即调用者栈帧的路径子串**（`/sessions/store.ts:\d+`）认身份。于是
 * `test/sessions/store.ts` 这种同名路径可以静默冒充 daemon（r7 blocker
 * `P1:daemon-exemption-frame-spoof`）——又一处"按拼写认身份"。
 *
 * 轮 8 的处置不是修匹配，而是**删掉豁免这个概念**：判据范围收窄成一份**显式声明的业务文件
 * 清单**（`BUSINESS_UDS_FILES`，39 个真驱动 UDS 夹具的回归文件）。清单外的文件（传输适配器 /
 * 故障注入 / 进程内跑 store 的用例）根本不在范围内⇒不需要任何豁免；清单内的文件构造过一次
 * 就红，与写法、调用栈、模块图无关。
 *
 * ---------------------------------------------------------------------------
 * 本文件钉住的四件事实（全部可执行，无一靠源码文本命中）
 * ---------------------------------------------------------------------------
 *  1. **纯判据语义**：清单内 ⇒ 点名文件与次数；清单外 ⇒ 放行（**不需要豁免表**）；
 *     零次 ⇒ 放行；路径精确相等（近邻/后缀不得混入）。
 *  2. **账本不识身份**：从 `test/fixtures/direct-construction/sessions/store.ts`（路径逐字
 *     冒充 daemon 的 store）构造一次 ⇒ 账本必须 +1。判据若被改回按栈帧认身份，这条红。
 *  3. **真结算真的在跑**：`test/setup.ts` 的 afterEach 会在用例之间把账本清零 ——
 *     上一个用例故意留下 1 次未结算的构造，本用例开局读账必须是 0。
 *  4. **范围内拦 / 范围外放行**（真子进程）：三条拼写探针（别名 / 命名空间 / 动态 import）
 *     在探针范围里 ⇒ 退出码非 0 且逐条点名；`out-of-scope.probe.ts` 在真 `test/setup.ts`
 *     的范围内是清单外 ⇒ 退出码 0；零构造探针 ⇒ 退出码 0（防装置恒红）。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原；日志见证据目录 `mut-r8-*`）：
 *   - 业务文件（`test/claim.test.ts`）里用别名拼写构造一次 ⇒ 真结算点名该文件；
 *   - 删掉 `test/setup.ts` 的 afterEach 结算 ⇒ 用例 3 红，且业务文件的构造静默逃逸；
 *   - 账本不计数（构造函数不调 `noteDirectConstruction`）⇒ 用例 2 红；
 *   - 判据把"清单内"改成恒放行 ⇒ 用例 1 红。
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { DirectOneDevClient } from "../../src/client.js";
import { takeDirectConstructions } from "../../src/runtime/direct-construction-census.js";
import { spoofedDaemonConstruction } from "../fixtures/direct-construction/sessions/store.js";
import { assertUdsBusinessClient } from "../support/business-runtime-fixture.js";
import { judgeDirectConstruction, testRelPath } from "../support/direct-construction-judge.js";
import { BUSINESS_UDS_FILES } from "../support/transport-whitelists.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VITEST = path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs");
const PROBE_CONFIG = path.join(
	REPO_ROOT,
	"test/fixtures/direct-construction/vitest.probe.config.ts"
);
const PROBE_DIR = "test/fixtures/direct-construction";

/** 受管清单里的一个真业务文件（判据与真结算共用同一份数据）。 */
const BUSINESS_SAMPLE = "test/claim.test.ts";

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

describe("guard: 业务回归的 Direct 构造结算（pi-onedev#175 轮 8）", () => {
	it("纯判据：清单内 ⇒ 点名文件与次数；清单外 ⇒ 放行；路径精确相等", () => {
		// ① 清单内构造过 ⇒ 必须失败，且**点名文件与次数**（次数不是"有没有"）。
		for (const count of [1, 3]) {
			const verdict = judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, BUSINESS_SAMPLE),
				count,
				businessFiles: BUSINESS_UDS_FILES,
			});
			expect(verdict.ok).toBe(false);
			if (verdict.ok) throw new Error("unreachable");
			expect(verdict.message).toContain(BUSINESS_SAMPLE);
			expect(verdict.message).toContain(`${String(count)} 次`);
		}

		// ② 清单内但零构造 ⇒ 放行（绝大多数业务用例的正常态）。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, BUSINESS_SAMPLE),
				count: 0,
				businessFiles: BUSINESS_UDS_FILES,
			})
		).toEqual({ ok: true, file: BUSINESS_SAMPLE, count: 0 });

		// ③ 清单**外**的文件构造过多少次都放行 —— 且不需要任何豁免表：
		//    适配器 / 故障注入 / 进程内 store 用例本来就不在业务清单里。
		for (const outside of [
			"test/runtime-metrics.test.ts",
			"test/uds-isomorphism.test.ts",
			"test/session-pool-singleflight.test.ts",
			"test/fixtures/direct-construction/out-of-scope.probe.ts",
		]) {
			expect(
				judgeDirectConstruction({
					testPath: path.join(REPO_ROOT, outside),
					count: 7,
					businessFiles: BUSINESS_UDS_FILES,
				}).ok,
				`${outside} 不在业务清单里 ⇒ 结算不该对它说话（没有豁免机制）`
			).toBe(true);
		}

		// ④ 路径必须**精确相等**：业务文件的近邻/后缀路径不得借清单命中。
		for (const nearMiss of [
			`${BUSINESS_SAMPLE}.bak`,
			"test/guards/claim.test.ts",
			"test/fixtures/direct-construction/sessions/claim.test.ts",
		]) {
			expect(
				judgeDirectConstruction({
					testPath: path.join(REPO_ROOT, nearMiss),
					count: 1,
					businessFiles: BUSINESS_UDS_FILES,
				}).ok,
				`${nearMiss} 不是 ${BUSINESS_SAMPLE}，不得按前缀/后缀命中`
			).toBe(true);
		}

		// ⑤ testPath 归一化：绝对路径 / 反斜杠 / 无路径都能落到仓库相对路径。
		expect(testRelPath("/a/b/test/claim.test.ts")).toBe(BUSINESS_SAMPLE);
		expect(testRelPath("C:\\repo\\test\\claim.test.ts")).toBe(BUSINESS_SAMPLE);
		expect(testRelPath("<no-test-path>")).toBe("<no-test-path>");
		expect(BUSINESS_UDS_FILES).toContain(BUSINESS_SAMPLE);
	});

	it("账本不识身份：冒充 /sessions/store.ts 的调用者照样被计数（r7 豁免机制已删除）", () => {
		// 起账干净（上一个用例若是清单外文件，它自己那笔已被真结算 drain）。
		takeDirectConstructions();
		spoofedDaemonConstruction();
		expect(
			takeDirectConstructions(),
			"冒充 daemon 的调用者被豁免了 ⇒ 账本里又出现了按栈帧/路径认身份的判定"
		).toBe(1);

		// 🔴 故意留下 1 次**未结算**的构造：下一个用例开局读账必须被真结算清成 0。
		spoofedDaemonConstruction();
	});

	it("真结算真的在跑：test/setup.ts 的 afterEach 把上一个用例的残留账清零", () => {
		expect(
			takeDirectConstructions(),
			"上一个用例留下了未结算的构造 ⇒ test/setup.ts 的 afterEach 结算没有执行（死账本）"
		).toBe(0);
	});

	it("跨模块图同一本账：dist 图里的构造也能被 src 图的结算读到（dist 陈旧会响亮失败）", async () => {
		// 业务回归验的是 dist 产物（Pi 真正加载的那份），结算跑在 src 图 —— 两本账必须是一本
		// （Symbol.for 槽）。这条用例同时是 **dist 新鲜度** 的判据：dist 若还是旧版本编译的
		// （旧账本形状），读次数会 fail-closed 抛错，而不是静默返回 0（r8 实测过这种假绿）。
		takeDirectConstructions();
		const distClient = (await import("../../dist/client.js")) as {
			DirectOneDevClient: new (a: unknown) => unknown;
		};
		new distClient.DirectOneDevClient({
			name: "dist-probe",
			server: "http://127.0.0.1:11",
			token: "probe-placeholder",
		});
		expect(
			takeDirectConstructions(),
			"dist 图构造的那一次没有被 src 图的账本读到 ⇒ 两个模块图分裂成了两本账，或 dist 陈旧"
		).toBe(1);
	});

	it("正向断言是承重的：把 Direct 当业务客户端交给夹具 ⇒ 夹具指名拒绝", async () => {
		// 本文件不在受管业务清单里（它是守卫本身），所以可以自由构造 Direct —— 这正是
		// "清单外不需要任何豁免机制"的现场：账本记了它，但结算不对本文件说话。
		const direct = new DirectOneDevClient({
			name: "negative-control",
			server: "http://127.0.0.1:6",
			token: "probe-placeholder",
		});
		await expect(assertUdsBusinessClient(direct)).rejects.toThrow(/不是 UdsOneDevClient/);
	});

	it(
		"范围内拦 / 范围外放行：别名 / 命名空间 / 动态 import 退出码非 0 并点名，清单外探针退出码 0",
		{ timeout: 180_000 },
		async () => {
			const inScope = [
				`${PROBE_DIR}/alias-import.probe.ts`,
				`${PROBE_DIR}/namespace-import.probe.ts`,
				`${PROBE_DIR}/dynamic-import.probe.ts`,
			];
			const r = runProbes(inScope.map((p) => path.basename(p)));
			expect(
				r.status,
				`三条构造探针必须让 vitest 退出码非 0（实际 ${String(r.status)}）\n${r.output}`
			).not.toBe(0);
			// 每个探针都被**单独点名**（不是"整份文件里有一条失败"就算数）。
			for (const probe of inScope) {
				expect(r.output, `结算没有点名 ${probe}\n${r.output}`).toContain(probe);
			}
			expect(r.output).toContain("共 1 次");
		}
	);

	it(
		"范围外探针（真 setup.ts 的清单外）退出码 0：收窄后的不变量不再对适配器说话",
		{
			timeout: 120_000,
		},
		async () => {
			const r = runProbes(["out-of-scope.probe.ts"]);
			expect(r.status, `清单外的构造必须放行（实际 ${String(r.status)}）\n${r.output}`).toBe(0);
			expect(r.output).toContain("1 passed");
		}
	);

	it("负控：零构造探针退出码 0（装置不是恒红）", { timeout: 120_000 }, async () => {
		const r = runProbes(["allow-none.probe.ts"]);
		expect(r.status, `零构造探针必须绿（实际 ${String(r.status)}）\n${r.output}`).toBe(0);
		expect(r.output).toContain("1 passed");
	});
});
