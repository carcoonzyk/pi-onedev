/**
 * Vitest 全局夹具（pi-onedev#175 轮 7）。
 *
 * ---------------------------------------------------------------------------
 * 病史（六轮守卫的终点）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里把 `process.env.PI_ONEDEV_TRANSPORT = "direct"` 钉给全部业务用例；轮 3 删除。
 * 轮 3–5 又用「beforeAll/beforeEach 采样 + 语法枚举 census」去守"没人再把传输钉回 direct"，
 * reviewer 每轮换一种**等价写法**就绕过（别名接收者 / 元素访问 / stubEnv / 整对象替换 /
 * 命名空间自授权）。轮 6 索性把被守的机制删掉（`src/client-factory.ts` 不再读
 * PI_ONEDEV_TRANSPORT，工厂恒 UDS），传输口径不再是一个可拧的旋钮。
 *
 * 轮 7：只剩一条"测试侧不得直接构造 Direct"的判据，也换成**运行时**事实 ——
 * 构造函数记账（`src/runtime/direct-construction-census.ts`），本文件在每个用例结束后
 * 结算（`afterEach`）。于是别名 import / `import * as` / 动态 import / 任何构造形态
 * 都会经过构造函数，拼写不再是可逃逸的维度。判据本体是纯函数
 * `test/support/direct-construction-judge.ts`；白名单是
 * `test/support/transport-whitelists.ts` 的 EXPLICIT_DIRECT_FILES。
 *
 * 另外负责收掉夹具创建的 sandbox（真实 JIT daemon，按所有权锁里的 pid；客户端先关，
 * 再杀 daemon）。
 */
import { afterAll, afterEach, expect } from "vitest";

import { takeDirectConstructions } from "../src/runtime/direct-construction-census.js";
import { disposeBusinessRuntime } from "./support/business-runtime-fixture.js";
import { judgeDirectConstruction } from "./support/direct-construction-judge.js";
import { EXPLICIT_DIRECT_FILES } from "./support/transport-whitelists.js";

// 🔴 唯一结算点（pi-onedev#175 轮 7）：记账 → 纯判据 → 抛错 → 清零。
// 任何形态的 Direct 构造都在这里被数到；白名单之外的测试文件构造过一次就会红，
// 报错文本点名**文件与次数**。清零在同一处完成，跨用例不污染（也保证下一个用例从 0 起算）。
afterEach(() => {
	const verdict = judgeDirectConstruction({
		testPath: expect.getState().testPath ?? "<no-test-path>",
		count: takeDirectConstructions(),
		whitelist: EXPLICIT_DIRECT_FILES,
	});
	if (!verdict.ok) throw new Error(verdict.message);
});

afterAll(async () => {
	await disposeBusinessRuntime();
});
