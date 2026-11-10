/**
 * Vitest 全局夹具（pi-onedev#175 轮 7 建，轮 8 收窄范围）。
 *
 * ---------------------------------------------------------------------------
 * 病史（七轮守卫的终点）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里把 `process.env.PI_ONEDEV_TRANSPORT = "direct"` 钉给全部业务用例；轮 3 删除。
 * 轮 3–5 又用「beforeAll/beforeEach 采样 + 语法枚举 census」去守"没人再把传输钉回 direct"，
 * reviewer 每轮换一种等价写法就绕过。轮 6 索性把被守的机制删掉（工厂不再读
 * PI_ONEDEV_TRANSPORT，恒 UDS），传输口径不再是一个可拧的旋钮。
 *
 * 轮 7：只剩一条"测试侧不得直接构造 Direct"的判据，也换成**运行时**事实（构造函数记账）。
 * 但它给 daemon 会话开了个按**调用栈路径子串**认身份的豁免 ⇒ `test/sessions/store.ts`
 * 可以静默冒充（r7 blocker `P1:daemon-exemption-frame-spoof`）。
 *
 * 轮 8：删掉豁免，把不变量的**范围**写成一份显式声明的受管业务清单
 * （`BUSINESS_UDS_FILES`，39 个真驱动 UDS 夹具的回归文件）。于是：
 *  - 清单内文件构造一次 Direct ⇒ 本文件的 afterEach 点名文件与次数并抛错；
 *  - 清单外文件（传输适配器 / 故障注入 / 进程内 store 用例 / 探针）**不在范围内**，
 *    不需要任何豁免机制。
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
import { BUSINESS_UDS_FILES } from "./support/transport-whitelists.js";

// 🔴 唯一结算点（pi-onedev#175 轮 7 建，轮 8 收窄）：记账 → 纯判据 → 抛错 → 清零。
// 任何形态的 Direct 构造都在这里被数到；**受管业务清单**里的文件构造过一次就会红，
// 报错文本点名**文件与次数**。清单外的文件读一次就被放行（清零在同一处完成，
// 跨用例不污染，也保证下一个用例从 0 起算）。
afterEach(() => {
	const verdict = judgeDirectConstruction({
		testPath: expect.getState().testPath ?? "<no-test-path>",
		count: takeDirectConstructions(),
		businessFiles: BUSINESS_UDS_FILES,
	});
	if (!verdict.ok) throw new Error(verdict.message);
});

afterAll(async () => {
	await disposeBusinessRuntime();
});
