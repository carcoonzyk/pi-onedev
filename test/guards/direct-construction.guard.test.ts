/**
 * 守卫：业务回归的 Direct 构造结算（pi-onedev#175 轮 7 立项；轮 8 收窄；轮 9 翻成 fail-closed）。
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
 * 清单**（`BUSINESS_UDS_FILES`，39 个真驱动 UDS 夹具的回归文件）。清单内构造一次就红，
 * 与写法、调用栈、模块图无关。
 *
 * 轮 9（r8 判词 P2-1 / W-1 / W-2）把三处"问都不问"的空档补上：
 *  - 清单**外**不再默认放行：构造过 Direct 的文件要么是受管业务文件（红），要么在
 *    `OUT_OF_SCOPE_DIRECT_FILES` 里显式声明（绿），其余**一律红**（reviewer M-B 形状：
 *    新增测试文件构造真 Direct 曾是 exit 0）；
 *  - 拿不到 `testPath` 不再兜底成 `"<no-test-path>"` 然后落进"清单外"（fail-closed）；
 *  - 结算不再只挂 afterEach：`test/setup.ts` 增加**终局结算**，afterAll 阶段的构造也被结算。
 *
 * ---------------------------------------------------------------------------
 * 本文件钉住的事实（全部可执行，无一靠源码文本命中）
 * ---------------------------------------------------------------------------
 *  1. **纯判据语义**：业务文件 ⇒ 点名文件与次数（`code=BUSINESS_FILE`）；已声明适配器 ⇒ 放行；
 *     **未声明 ⇒ 判红**（`code=UNDECLARED`）；业务判定优先于适配器；路径精确相等。
 *  2. **fail-closed**：`testPath` 为 `undefined` / `""` / `"<no-test-path>"` / 空白 ⇒ 判红
 *     （`code=NO_TEST_PATH`），且零构造也不放行。
 *  3. **适配器清单被钉住**：键集合与冻结字面量逐条相等、理由长度 > 10、文件真实存在、
 *     与业务清单不相交。
 *  4. **账本不识身份**：从 `test/fixtures/direct-construction/sessions/store.ts`（路径逐字
 *     冒充 daemon 的 store）构造一次 ⇒ 账本必须 +1。判据若被改回按栈帧认身份，这条红。
 *  5. **真结算真的在跑**：`test/setup.ts` 的 afterEach 会在用例之间把账本清零 ——
 *     上一个用例故意留下 1 次未结算的构造，本用例开局读账必须是 0。
 *  6. **真子进程的两批探针**：三条拼写探针（别名/命名空间/动态 import）在业务范围里 ⇒ 非 0 且
 *     逐条点名；第二批五条同跑 —— 已声明适配器 + 零构造必须绿（vitest 计数行 `3 failed | 2 passed`
 *     是第三方证据），**未声明 / afterAll 构造 / testPath 缺失**三条必须红且逐条点名判据文本。
 *
 * 🔴 变异自证（可编译破坏 → 精确红 → 原子还原；日志见证据目录 `mut-r9-*`）：
 *   - 删掉夹具交付前那行 `await assertUdsBusinessClient(cli)` ⇒ `business-uds-transport` 的注入
 *     用例红（`mut-r9-M1-*.log`；r8 时同形变异是 20/20 全绿）；
 *   - 删掉 `test/setup.ts` 的终局结算 ⇒ 用例 6 的第二批探针红（afterall 的判据文本缺失，`mut-r9-M2-*`）；
 *   - 判据把 fail-closed 分支改成放行 ⇒ 用例 2 + testPath 缺失探针红（`mut-r9-M3-*`）；
 *   - 判据把"未声明"改成放行 ⇒ 用例 1 + 未声明探针红（`mut-r9-M4-*`）；
 *   - 给适配器清单加一条 ⇒ 用例 3 红（`mut-r9-M5-*`）。
 */ import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { DirectOneDevClient } from "../../src/client.js";
import { takeDirectConstructions } from "../../src/runtime/direct-construction-census.js";
import { spoofedDaemonConstruction } from "../fixtures/direct-construction/sessions/store.js";
import { assertUdsBusinessClient } from "../support/business-runtime-fixture.js";
import {
	NO_TEST_PATH,
	judgeDirectConstruction,
	testRelPath,
} from "../support/direct-construction-judge.js";
import { BUSINESS_UDS_FILES, OUT_OF_SCOPE_DIRECT_FILES } from "../support/transport-whitelists.js";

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
	/**
	 * 冻结的适配器键集合（r9）：任何新增/删除都必须同时改这里 ⇒ 强制出现两处可见 diff，
	 * 让"往范围外清单里塞一个文件"变成 reviewer 一眼能看见的动作，而不是静默放宽。
	 */
	const FROZEN_ADAPTER_FILES = [
		"test/body-encoding.test.ts",
		"test/fixtures/direct-construction/declared-adapter.probe.ts",
		"test/guards/cancellation-fetch.guard.test.ts",
		"test/guards/config-cause.guard.test.ts",
		"test/guards/direct-construction.guard.test.ts",
		"test/guards/foolproof-cause.guard.test.ts",
		"test/guards/paging-signal.guard.test.ts",
		"test/ready-query.test.ts",
		"test/runtime-contract.test.ts",
		"test/runtime-failure.test.ts",
		"test/runtime-metrics.test.ts",
		"test/session-generation.test.ts",
		"test/session-me-redaction.test.ts",
		"test/session-pool-diagnostics.test.ts",
		"test/session-pool-singleflight.test.ts",
		"test/uds-isomorphism.test.ts",
		"test/wire-hygiene.test.ts",
	].sort();

	const ADAPTERS = Object.keys(OUT_OF_SCOPE_DIRECT_FILES);

	it("纯判据：业务文件点名与次数 / 已声明适配器放行 / **未声明拒绝** / 路径精确相等", () => {
		// ① 业务清单内构造过 ⇒ 必须失败，且**点名文件与次数**（次数不是"有没有"）。
		for (const count of [1, 3]) {
			const verdict = judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, BUSINESS_SAMPLE),
				count,
				businessFiles: BUSINESS_UDS_FILES,
				adapterFiles: ADAPTERS,
			});
			expect(verdict.ok).toBe(false);
			if (verdict.ok) throw new Error("unreachable");
			expect(verdict.code).toBe("BUSINESS_FILE");
			expect(verdict.message).toContain(BUSINESS_SAMPLE);
			expect(verdict.message).toContain(`${String(count)} 次`);
		}

		// ② 业务清单内但零构造 ⇒ 放行（绝大多数业务用例的正常态）。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, BUSINESS_SAMPLE),
				count: 0,
				businessFiles: BUSINESS_UDS_FILES,
				adapterFiles: ADAPTERS,
			})
		).toEqual({ ok: true, file: BUSINESS_SAMPLE, count: 0 });

		// ③ 已声明的范围外适配器 ⇒ 放行。这是**声明**不是豁免：键集合被下面那条用例冻结，
		//    理由被断言，业务判定永远优先。
		for (const declared of ADAPTERS) {
			expect(
				judgeDirectConstruction({
					testPath: path.join(REPO_ROOT, declared),
					count: 7,
					businessFiles: BUSINESS_UDS_FILES,
					adapterFiles: ADAPTERS,
				}).ok,
				`${declared} 已声明为范围外适配器 ⇒ 应放行`
			).toBe(true);
		}

		// ④ 🔴 默认拒绝（r8 / P2-1；reviewer M-B 形状）：构造过 Direct 却**没声明**的文件必须红。
		//    r8 在这里是"清单外一律放行" ⇒ 新增测试文件构造真 Direct 就换来 exit 0。
		for (const undeclared of [
			"test/zz-new-regression.test.ts",
			"test/guards/zz-new.guard.test.ts",
			"test/fixtures/direct-construction/undeclared.probe.ts",
			"test/sessions/store.ts",
		]) {
			const verdict = judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, undeclared),
				count: 1,
				businessFiles: BUSINESS_UDS_FILES,
				adapterFiles: ADAPTERS,
			});
			expect(verdict.ok, `${undeclared} 未声明却构造了 Direct ⇒ 必须红`).toBe(false);
			if (verdict.ok) throw new Error("unreachable");
			expect(verdict.code).toBe("UNDECLARED");
			expect(verdict.message).toContain(undeclared);
			expect(verdict.message).toContain("OUT_OF_SCOPE_DIRECT_FILES");
		}

		// ⑤ 业务判定优先：同一个文件即便被塞进适配器清单，业务文件仍判红（加清单不能洗白）。
		const smuggled = judgeDirectConstruction({
			testPath: path.join(REPO_ROOT, BUSINESS_SAMPLE),
			count: 1,
			businessFiles: BUSINESS_UDS_FILES,
			adapterFiles: [...ADAPTERS, BUSINESS_SAMPLE],
		});
		expect(smuggled.ok).toBe(false);
		if (smuggled.ok) throw new Error("unreachable");
		expect(smuggled.code).toBe("BUSINESS_FILE");

		// ⑥ 路径必须**精确相等**：业务文件的近邻/后缀路径不得被当成业务文件命中
		//    （它们会走默认拒绝，判词里不得声称"在受管业务清单"）。
		for (const nearMiss of [
			`${BUSINESS_SAMPLE}.bak`,
			"test/guards/claim.test.ts",
			"test/fixtures/direct-construction/sessions/claim.test.ts",
		]) {
			const verdict = judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, nearMiss),
				count: 1,
				businessFiles: BUSINESS_UDS_FILES,
				adapterFiles: ADAPTERS,
			});
			expect(verdict.ok, `${nearMiss} 不是 ${BUSINESS_SAMPLE} ⇒ 不得按前缀/后缀命中`).toBe(false);
			if (verdict.ok) throw new Error("unreachable");
			expect(verdict.code).toBe("UNDECLARED");
			expect(verdict.message).toContain("既不在受管业务清单");
		}

		// ⑦ testPath 归一化：绝对路径 / 反斜杠 / 缺路径都能落到仓库相对路径。
		expect(testRelPath("/a/b/test/claim.test.ts")).toBe(BUSINESS_SAMPLE);
		expect(testRelPath("C:\\repo\\test\\claim.test.ts")).toBe(BUSINESS_SAMPLE);
		expect(testRelPath(NO_TEST_PATH)).toBe(NO_TEST_PATH);
		expect(BUSINESS_UDS_FILES).toContain(BUSINESS_SAMPLE);
	});

	it("🔴 fail-closed：拿不到 testPath ⇒ 直接判失败并说明（r8 / W-1）", () => {
		for (const missing of [undefined, "", NO_TEST_PATH, "   "]) {
			const verdict = judgeDirectConstruction({
				testPath: missing,
				count: 0,
				businessFiles: BUSINESS_UDS_FILES,
				adapterFiles: ADAPTERS,
			});
			expect(verdict.ok, `testPath=${JSON.stringify(missing)} 缺失时不得放行`).toBe(false);
			if (verdict.ok) throw new Error("unreachable");
			expect(verdict.code).toBe("NO_TEST_PATH");
			expect(verdict.message).toContain("拿不到当前测试文件路径");
		}
		// 反证：只要有 testPath（哪怕零构造）就不是 NO_TEST_PATH（判据不是恒红）。
		expect(
			judgeDirectConstruction({
				testPath: path.join(REPO_ROOT, "test/smoke.test.ts"),
				count: 0,
				businessFiles: BUSINESS_UDS_FILES,
			}).ok
		).toBe(true);
	});

	it("范围外适配器清单被钉住：键集合冻结 / 理由非空 / 文件存在 / 与业务清单不相交", () => {
		const declared = Object.keys(OUT_OF_SCOPE_DIRECT_FILES).sort();
		expect(
			declared,
			"适配器清单的键集合变了：请复核新条目是否真的是「范围外适配器」，再同步 FROZEN_ADAPTER_FILES"
		).toEqual(FROZEN_ADAPTER_FILES);
		for (const [rel, reason] of Object.entries(OUT_OF_SCOPE_DIRECT_FILES)) {
			expect(reason.length, `${rel} 的理由不能是占位文本`).toBeGreaterThan(10);
			expect(existsSync(path.join(REPO_ROOT, rel)), `${rel} 不存在（清单过期）`).toBe(true);
		}
		expect(
			declared.filter((rel) => BUSINESS_UDS_FILES.includes(rel)),
			"受管业务文件不得同时被声明成范围外适配器（业务判定优先，但清单本身也不许自相矛盾）"
		).toEqual([]);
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
		// 本文件已声明在 OUT_OF_SCOPE_DIRECT_FILES 里（守卫自身的负控必须能构造 Direct），
		// 所以结算放行；若哪天本文件被写进受管业务清单，结算会立刻点名它。
		const direct = new DirectOneDevClient({
			name: "negative-control",
			server: "http://127.0.0.1:6",
			token: "probe-placeholder",
		});
		await expect(assertUdsBusinessClient(direct)).rejects.toThrow(/不是 UdsOneDevClient/);
	});

	it(
		"范围内拦：别名 / 命名空间 / 动态 import 退出码非 0 并逐条点名",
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
			// 红的原因必须是**受管业务清单**（PROBE_SCOPE 把这三条追加进业务范围），不是默认拒绝：
			// 否则这组用例就退化成"任何构造都红"，再也证明不了业务规则本身。
			expect(r.output).toContain("该文件在受管业务清单");
		}
	);

	it(
		"五条探针同批：已声明适配器与零构造必须绿（2 passed）、三条越界必须红并逐条点名",
		{ timeout: 180_000 },
		async () => {
			const r = runProbes([
				"declared-adapter.probe.ts",
				"allow-none.probe.ts",
				"undeclared.probe.ts",
				"afterall.probe.ts",
				"no-testpath.probe.ts",
			]);
			// 剥掉 ANSI，才能对 vitest 自己的计数行做断言（ESC 由 fromCharCode 构造，避免源码里出现控制字符）。
			const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
			const plain = r.output.replace(ansi, "");
			expect(
				r.status,
				`三条越界探针必须让 vitest 退出码非 0（r8 的 fail-open 下这里是 exit 0）\n${plain}`
			).not.toBe(0);
			// 绿的那两条必须真的绿（否则判据恒红 / 恒绿都说不通）：vitest 计数行是第三方证据。
			expect(plain, `已声明适配器与零构造探针必须通过\n${plain}`).toMatch(/3 failed \| 2 passed/);
			// 🔴 关键：**判据不得点名**那两条绿探针。只数 pass 数是会撞车的 —— afterAll 阶段的失败在
			// vitest 里不计入 "Tests" 计数，于是"少判一条绿"与"多条红"可以凑成同一个 3/2 计数
			// （r9 的 M8 实测就是这样被吃掉的）。判据文本里出现它们 = 某次结算把它们当成了越界。
			for (const green of ["declared-adapter.probe.ts", "allow-none.probe.ts"]) {
				expect(plain, `判据点名了本该放行的 ${green}\n${plain}`).not.toContain(`${green} 共`);
			}
			// 每条红断言都打在**判据自己的文本**上（含仓库相对路径与次数），不是 vitest 的文件头：
			// ① r8 / P2-1（reviewer M-B 形状）：未声明的文件构造 Direct ⇒ 默认拒绝；
			expect(plain).toContain(
				"Direct 构造结算：test/fixtures/direct-construction/undeclared.probe.ts 共 1 次"
			);
			expect(plain).toContain("OUT_OF_SCOPE_DIRECT_FILES");
			// ② r8 / W-2：afterAll 阶段的构造被终局结算读到；
			expect(plain).toContain(
				"Direct 构造结算：test/fixtures/direct-construction/afterall.probe.ts 共 1 次"
			);
			// ③ r8 / W-1：拿不到 testPath ⇒ fail-closed 并说明。
			expect(plain).toContain("Direct 构造结算 fail-closed：拿不到当前测试文件路径");
		}
	);
});
