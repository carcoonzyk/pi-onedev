/**
 * Direct 构造结算的**纯判据**（pi-onedev#175 轮 7）。
 *
 * 为什么是纯函数：唯一调用点是 `test/setup.ts` 的 `afterEach`（每个测试文件跑完收账），
 * 判据本身必须能脱离 vitest 生命周期被逐条驱动（白名单放行 / 非白名单点名 / 零次放行）。
 * 它不做 I/O、不读环境、不看时钟：入参只有 `{ testPath, count, whitelist }`。
 *
 * 事实源分工（单一来源，无第二份清单）：
 *   - **次数**：`src/runtime/direct-construction-census.ts`（构造函数里的运行时计数）；
 *   - **白名单**：`test/support/transport-whitelists.ts` 的 `EXPLICIT_DIRECT_FILES`
 *     （传输适配器 / 差分 / 故障注入；业务用例与注册面不得进入）。
 */

/** 结算输入：当前测试文件路径、本文件期间的构造次数、允许构造的文件清单。 */
export interface DirectConstructionInput {
	testPath: string;
	count: number;
	whitelist: Record<string, string>;
}

/** 结算结果：`ok: false` 时 `message` 直接作为抛出文本（点名文件与次数）。 */
export type DirectConstructionVerdict =
	| { ok: true; file: string; count: number }
	| { ok: false; file: string; count: number; message: string };

/** vitest 的 `testPath` 是绝对路径（Windows 用反斜杠）→ 仓库相对路径 `test/…`。 */
export function testRelPath(testPath: string): string {
	const normalized = testPath.replaceAll("\\", "/");
	const marker = "/test/";
	const at = normalized.lastIndexOf(marker);
	return at >= 0 ? normalized.slice(at + 1) : normalized;
}

/**
 * 结算一个测试文件的 Direct 构造账。
 *
 * 三条判据，全部只看**数据**（不看源码拼写、不做文本命中）：
 *  1. `count <= 0` ⇒ 放行（没构造过就没有可争议的东西）；
 *  2. 文件在白名单里（精确相等）⇒ 放行（传输适配器 / 差分 / 故障注入，逐条带理由）；
 *  3. 其余一律失败，并点名文件与次数。
 *
 * 白名单里"点名了却没构造"不判红：运行时账本只能看见"谁构造了"，看不见"谁本该构造"，
 * 所以这里刻意不做双向对账（那是静态清单之间的事，已随静态 census 一并删除）。
 */
export function judgeDirectConstruction(input: DirectConstructionInput): DirectConstructionVerdict {
	const file = testRelPath(input.testPath);
	const count = Number.isFinite(input.count) && input.count > 0 ? Math.trunc(input.count) : 0;
	if (count === 0) return { ok: true, file, count };
	if (Object.hasOwn(input.whitelist, file)) return { ok: true, file, count };
	const message = [
		`Direct 构造结算：${file} 共 ${String(count)} 次 —— 该文件不在传输白名单（test/support/transport-whitelists.ts 的 EXPLICIT_DIRECT_FILES）里。`,
		"判据是**运行时构造次数**（src/runtime/direct-construction-census.ts），不是源码拼写：别名 import / import * as / 动态 import 一样会被数到。",
		"业务与注册面用例请改用 test/support/business-runtime-fixture.ts 的真 UDS 夹具；确需直接持有 Direct（差分 / 适配器 / 故障注入）则把文件逐条登记进 EXPLICIT_DIRECT_FILES 并写明理由。",
	].join("\n");
	return { ok: false, file, count, message };
}
