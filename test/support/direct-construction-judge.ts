/**
 * Direct 构造结算的**纯判据**（pi-onedev#175 轮 7 建，轮 8 收窄成"受管业务清单"）。
 *
 * 为什么是纯函数：唯一调用点是 `test/setup.ts` 的 `afterEach`（每个用例结束收账），
 * 判据本身必须能脱离 vitest 生命周期被逐条驱动（清单内点名 / 清单外放行 / 零次放行 /
 * 路径精确相等）。它不做 I/O、不读环境、不看时钟、**不看源码文本**：入参只有
 * `{ testPath, count, businessFiles }`。
 *
 * ---------------------------------------------------------------------------
 * 轮 8 的语义：范围就是那份显式声明的业务清单
 * ---------------------------------------------------------------------------
 * 三条判据，全部只看数据：
 *  1. `count <= 0` ⇒ 放行（没构造过就没有可争议的东西）；
 *  2. 文件（仓库相对路径，**精确相等**）在受管业务清单里 ⇒ 失败，点名文件与次数；
 *  3. 其余一律放行 —— 清单外的文件（传输适配器 / 故障注入 / 进程内 store 用例 / 探针）
 *     **不需要任何豁免机制**，因为它们不在范围内。
 *
 * 轮 7 的写法相反：范围是"除白名单外的全部文件"，于是 daemon 会话用例必须被豁免，而豁免
 * 身份只能靠**调用栈路径子串**认定 ⇒ `test/sessions/store.ts` 可静默冒充
 * （`P1:daemon-exemption-frame-spoof`）。把范围写成显式的业务清单之后，豁免这个概念不存在了，
 * 也就没有身份可冒充；业务文件构造 Direct 时**无论写法、调用栈、模块图**都会被点名。
 *
 * 事实源分工（单一来源，无第二份清单）：
 *   - **次数**：`src/runtime/direct-construction-census.ts`（构造函数里的运行时计数）；
 *   - **范围**：`test/support/transport-whitelists.ts` 的 `BUSINESS_UDS_FILES`
 *     （39 个真驱动业务 UDS 夹具的回归文件；守卫对它做双向对账）。
 */

/** 结算输入：当前测试文件路径、本用例期间的构造次数、受管业务清单。 */
export interface DirectConstructionInput {
	testPath: string;
	count: number;
	businessFiles: readonly string[];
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
 * 边界（有意为之，写在这里以免又被当成"缺口"）：
 *  - 清单**外**的文件构造多少次都不判红 —— 它们的断言对象就是传输实现本身（差分/适配器/
 *    故障注入），或它们驱动的是 daemon 侧的进程内 store（那是生产行为，不是"测试偷懒直连"）。
 *    这不是豁免：判据从来没打算对它们说话。
 *  - 清单**内**的文件即使构造 1 次也判红：业务回归一旦退回直连，"真 UDS"的断言就再也不能
 *    证明生产路径。
 */
export function judgeDirectConstruction(input: DirectConstructionInput): DirectConstructionVerdict {
	const file = testRelPath(input.testPath);
	const count = Number.isFinite(input.count) && input.count > 0 ? Math.trunc(input.count) : 0;
	if (count === 0) return { ok: true, file, count };
	if (!input.businessFiles.includes(file)) return { ok: true, file, count };
	const message = [
		`Direct 构造结算：${file} 共 ${String(count)} 次 —— 该文件在受管业务清单（test/support/transport-whitelists.ts 的 BUSINESS_UDS_FILES）里，业务回归不得直接构造 Direct。`,
		"判据是**运行时构造次数**（src/runtime/direct-construction-census.ts），不是源码拼写，也不看调用栈：别名 import / import * as / 动态 import / 经别的模块转发，一样会被数到。",
		"业务与注册面用例请经 test/support/business-runtime-fixture.ts 的 `withUdsClient` / `startBusinessClient` 取真 UDS 客户端。",
	].join("\n");
	return { ok: false, file, count, message };
}
