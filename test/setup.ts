/**
 * Vitest 全局夹具（pi-onedev#175 轮 7 建；轮 8 收窄范围；轮 9 两条 fail-open 收口）。
 *
 * ---------------------------------------------------------------------------
 * 病史（九轮守卫的终点）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里把 `process.env.PI_ONEDEV_TRANSPORT = "direct"` 钉给全部业务用例；轮 3 删除。
 * 轮 3–5 又用「beforeAll/beforeEach 采样 + 语法枚举 census」去守"没人再把传输钉回 direct"，
 * reviewer 每轮换一种等价写法就绕过。轮 6 索性把被守的机制删掉（工厂不再读
 * PI_ONEDEV_TRANSPORT，恒 UDS），传输口径不再是一个可拧的旋钮。
 *
 * 轮 7：只剩一条"测试侧不得直接构造 Direct"的判据，换成**运行时**事实（构造函数记账）。
 * 但它给 daemon 会话开了个按**调用栈路径子串**认身份的豁免 ⇒ `test/sessions/store.ts`
 * 可以静默冒充（r7 blocker `P1:daemon-exemption-frame-spoof`）。
 *
 * 轮 8：删掉豁免，把不变量的**范围**写成一份显式声明的受管业务清单（`BUSINESS_UDS_FILES`）。
 * 清单内构造一次 ⇒ 点名文件与次数并抛错；清单外不问。
 *
 * 轮 9：把"清单外问都不问"的两处 fail-open 翻成 fail-closed ——
 *  ① `testPath` 拿不到时不再兜底成 `"<no-test-path>"` 然后落到清单外放行（r8 W-1）；
 *  ② 清单外的构造不再默认放行：要么是已声明的范围外适配器（`OUT_OF_SCOPE_DIRECT_FILES`），
 *     要么判红（r8 P2-1，reviewer M-B 形状：新增测试文件构造真 Direct ⇒ exit 0）；
 *  ③ 结算不再只挂在 afterEach 上：整文件结束时再做一次**终局结算**（r8 W-2，
 *     afterAll 里的构造此前既不结算也不 drain）。
 *
 * 判据本体是纯函数 `test/support/direct-construction-judge.ts`；次数的事实源是
 * `src/runtime/direct-construction-census.ts`（构造函数里的 +1，不抓栈、不认身份）。
 *
 * 另外负责收掉夹具创建的 sandbox（真实 JIT daemon，按所有权锁里的 pid；客户端先关，
 * 再杀 daemon）。
 */
import { afterAll, afterEach, expect } from "vitest";

import { takeDirectConstructions } from "../src/runtime/direct-construction-census.js";
import { disposeBusinessRuntime } from "./support/business-runtime-fixture.js";
import { judgeDirectConstruction } from "./support/direct-construction-judge.js";
import { BUSINESS_UDS_FILES, OUT_OF_SCOPE_DIRECT_FILES } from "./support/transport-whitelists.js";

const ADAPTER_FILES = Object.keys(OUT_OF_SCOPE_DIRECT_FILES);

/**
 * 🔴 逐用例结算：记账 → 纯判据 → 抛错 → 清零。
 *
 * 拿不到 testPath 时**不兜底**：`judgeDirectConstruction` 会按 fail-closed 判失败
 * （r8 W-1：旧写法 `?? "<no-test-path>"` 把"不知道是哪个文件"静默算成"清单外放行"）。
 */
afterEach(() => {
	const verdict = judgeDirectConstruction({
		testPath: expect.getState().testPath,
		count: takeDirectConstructions(),
		businessFiles: BUSINESS_UDS_FILES,
		adapterFiles: ADAPTER_FILES,
	});
	if (!verdict.ok) throw new Error(verdict.message);
});

/**
 * 🔴 终局结算（轮 9，r8 W-2）：整文件跑完后 afterEach 不再执行，于是 `afterAll` 阶段的构造
 * 此前既不结算也不 drain —— 业务文件在 afterAll 里退回直连也无人看见。
 *
 * 注册在 setup 里 ⇒ 按 vitest 的逆序语义在测试文件自己的 afterAll **之后**执行，
 * 因此能看见并结算它们。`finally` 保证 sandbox 一定被收掉（结算红了也不漏 daemon）。
 *
 * 归属用的 `testPath` 在 afterAll 阶段**仍然可读**（实测 vitest 3.2.7：文件级钩子里
 * `expect.getState().testPath` 就是本文件；被判据清空过的用例除外，那也是 fail-closed）。
 * 曾经想用 `beforeAll` 先抓一份备份 —— 实测删掉它所有用例照样全绿 ⇒ 那是**无判别用例的
 * 死接线**，按纪律没有加（mut-r9-M6 日志保留为反证）。
 */
afterAll(async () => {
	try {
		const verdict = judgeDirectConstruction({
			testPath: expect.getState().testPath,
			count: takeDirectConstructions(),
			businessFiles: BUSINESS_UDS_FILES,
			adapterFiles: ADAPTER_FILES,
		});
		if (!verdict.ok) throw new Error(verdict.message);
	} finally {
		await disposeBusinessRuntime();
	}
});
