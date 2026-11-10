/**
 * Direct 构造结算的**纯判据**（pi-onedev#175 轮 7 建；轮 8 收窄范围，轮 9 翻成 fail-closed）。
 *
 * 为什么是纯函数：唯一调用点是 `test/setup.ts` 的 afterEach / afterAll（每个用例结束、整文件结束
 * 各收一次账），判据本身必须能脱离 vitest 生命周期被逐条驱动（拿不到 testPath / 业务文件点名 /
 * 已声明适配器放行 / 未声明拒绝 / 路径精确相等）。它不做 I/O、不读环境、不看时钟、
 * **不看源码文本**：入参只有 `{ testPath, count, businessFiles, adapterFiles }`。
 *
 * ---------------------------------------------------------------------------
 * 轮 9：两条 fail-open 收口（r8 判词 P2-1 / W-1）
 * ---------------------------------------------------------------------------
 *  r8 的范围只有一份 `BUSINESS_UDS_FILES`，于是默认值是**放行**：
 *    - 清单外的文件（哪怕是一个**新**加的测试文件）构造真 Direct ⇒ 静默通过（reviewer M-B
 *      实测 exit 0）。历史 blocker 形态「业务用例悄悄退回直连」在"不再经夹具"的前提下无人看见。
 *    - `expect.getState().testPath` 缺失时 `test/setup.ts` 兜底成 `"<no-test-path>"` ⇒ 落到清单外
 *      ⇒ 放行（同样的 fail-open，只是对象从"文件"变成"身份"）。
 *
 *  r9 把默认值翻过来，两条都变成 fail-closed：
 *    ① 拿不到 testPath ⇒ **判失败**（判据没有可归属的对象，不能声称通过）；
 *    ② 构造过 Direct 却不是受管业务文件 ⇒ 必须在 `OUT_OF_SCOPE_DIRECT_FILES` 里**显式声明并给理由**
 *       才放行；两者都不是 ⇒ **判失败**（默认拒绝）。新增文件因此不可能静默直连。
 *
 * 事实源分工（单一来源，无第二份运行判据）：
 *   - **次数**：`src/runtime/direct-construction-census.ts`（构造函数里的运行时计数）；
 *   - **受管范围** / **范围外适配器**：`test/support/transport-whitelists.ts`（两份声明，守卫做
 *     结构断言 + 键集合冻结 + 运行时默认拒绝三面对账）。
 */

/** 结算输入：当前测试文件路径、本用例/本文件期间的构造次数、两份声明清单。 */
export interface DirectConstructionInput {
	/** `expect.getState().testPath`；`undefined` ⇒ 判据 fail-closed，不放行。 */
	testPath: string | undefined;
	count: number;
	/** 受管业务清单：业务回归一旦构造 Direct 就必须红。 */
	businessFiles: readonly string[];
	/** 已声明的范围外适配器（传输适配器 / 故障注入 / 进程内 store 用例 / 探针）。省略 ⇒ 空（更严）。 */
	adapterFiles?: readonly string[];
}

/** 失败原因（结构化判词；守卫既可以断言 `code`，也可以断言文本）。 */
type DirectConstructionFailureCode = "NO_TEST_PATH" | "BUSINESS_FILE" | "UNDECLARED";

/** 结算结果：`ok: false` 时 `message` 直接作为抛出文本（点名文件与次数）。 */
export type DirectConstructionVerdict =
	| { ok: true; file: string; count: number }
	| {
			ok: false;
			file: string;
			count: number;
			code: DirectConstructionFailureCode;
			message: string;
	  };

/** `test/setup.ts` 在拿不到 testPath 时曾用的兜底值；判据把它当"身份缺失"，不是"某个文件"。 */
export const NO_TEST_PATH = "<no-test-path>";

/** vitest 的 `testPath` 是绝对路径（Windows 用反斜杠）→ 仓库相对路径 `test/…`。 */
export function testRelPath(testPath: string): string {
	const normalized = testPath.replaceAll("\\", "/");
	const marker = "/test/";
	const at = normalized.lastIndexOf(marker);
	return at >= 0 ? normalized.slice(at + 1) : normalized;
}

function fail(
	code: DirectConstructionFailureCode,
	file: string,
	count: number,
	lines: readonly string[]
): DirectConstructionVerdict {
	return { ok: false, code, file, count, message: lines.join("\n") };
}

/**
 * 结算一个测试文件的 Direct 构造账。
 *
 * 四条判据（顺序即优先级）：
 *  1. **拿不到 testPath ⇒ 失败**（fail-closed；此时连"这是哪个文件"都不知道）；
 *  2. 零构造 ⇒ 放行（没构造过就没有可争议的东西）；
 *  3. 受管业务清单内的文件构造过 ⇒ 失败，点名文件与次数（业务回归不得退回直连）；
 *  4. 已声明的范围外适配器 ⇒ 放行；**其余一律失败**（默认拒绝，新文件不能静默直连）。
 */
export function judgeDirectConstruction(input: DirectConstructionInput): DirectConstructionVerdict {
	const file = testRelPath(input.testPath ?? "");
	const count = Number.isFinite(input.count) && input.count > 0 ? Math.trunc(input.count) : 0;

	if (file.trim().length === 0 || file === NO_TEST_PATH) {
		return fail("NO_TEST_PATH", NO_TEST_PATH, count, [
			"Direct 构造结算 fail-closed：拿不到当前测试文件路径（expect.getState().testPath）—— 判据不能把「不知道是谁」当成「清单外放行」。",
			"afterAll 阶段的 testPath 同样来自 expect.getState()（实测文件级钩子里可读）；若连它也是空的，说明测试不是在 vitest 的文件上下文里跑的，或有人把它清掉了。",
		]);
	}

	if (count === 0) return { ok: true, file, count };

	if (input.businessFiles.includes(file)) {
		return fail("BUSINESS_FILE", file, count, [
			`Direct 构造结算：${file} 共 ${String(count)} 次 —— 该文件在受管业务清单（test/support/transport-whitelists.ts 的 BUSINESS_UDS_FILES）里，业务回归不得直接构造 Direct。`,
			"判据是**运行时构造次数**（src/runtime/direct-construction-census.ts），不是源码拼写，也不看调用栈：别名 import / import * as / 动态 import / 经别的模块转发，一样会被数到。",
			"业务与注册面用例请经 test/support/business-runtime-fixture.ts 的 `withUdsClient` / `startBusinessClient` 取真 UDS 客户端。",
		]);
	}

	if ((input.adapterFiles ?? []).includes(file)) return { ok: true, file, count };

	return fail("UNDECLARED", file, count, [
		`Direct 构造结算：${file} 共 ${String(count)} 次 —— 该文件既不在受管业务清单（BUSINESS_UDS_FILES），也不在已声明的范围外适配器清单（OUT_OF_SCOPE_DIRECT_FILES）。`,
		"判据默认拒绝：测试树里任何文件一旦构造 Direct 都必须被显式声明 —— 业务回归请经 business-runtime-fixture 取真 UDS；确实是传输适配器 / 故障注入 / 进程内 store 用例 / 探针的，在 OUT_OF_SCOPE_DIRECT_FILES 里加一条理由（守卫钉住键集合与理由长度，任何新增都是可见 diff）。",
		"轮 8 这里默认放行，reviewer 用一个**新增**的测试文件构造真 Direct 就换来了 exit 0（P2:managed-scope-fail-open）。",
	]);
}
