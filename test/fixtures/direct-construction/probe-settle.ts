/**
 * 探针专用结算（pi-onedev#175 轮 8）。
 *
 * 为什么探针不能直接用 `test/setup.ts`：轮 8 的判据范围是**受管业务清单**
 * （`BUSINESS_UDS_FILES`，39 个真业务回归文件）。探针文件不是业务回归，按设计**不在**那份
 * 清单里——于是真结算对它们不说话（这正是"清单外不需要任何豁免机制"的另一面）。
 *
 * 所以这里做的是同一件事，只多一步：把**探针自己**追加进范围（`PROBE_SCOPE`，3 条）。
 * 复用的全是生产/真实件，没有第二套判据：
 *  - 账本：`src/runtime/direct-construction-census.ts` 的 `takeDirectConstructions()`；
 *  - 判据：`test/support/direct-construction-judge.ts` 的 `judgeDirectConstruction`；
 *  - 清单：`test/support/transport-whitelists.ts` 的 `BUSINESS_UDS_FILES`。
 *
 * 探针配置把本文件排在 `test/setup.ts` **之后**注册（见 vitest.probe.config.ts）：vitest 的
 * `afterEach` 按注册序的**逆序**执行，于是本文件先读数（此时账本还没被真结算 drain 掉），
 * 清单外的探针在本文件放行后，真结算再把它看到的 0 放行 —— 两条路径都被执行到。
 */
import { afterEach, expect } from "vitest";

import { takeDirectConstructions } from "../../../src/runtime/direct-construction-census.js";
import { judgeDirectConstruction } from "../../support/direct-construction-judge.js";
import { BUSINESS_UDS_FILES } from "../../support/transport-whitelists.js";

/** 探针的三种等价拼写（外加 out-of-scope 探针：它**故意**不在范围里）。 */
const PROBE_SCOPE = [
	"test/fixtures/direct-construction/alias-import.probe.ts",
	"test/fixtures/direct-construction/namespace-import.probe.ts",
	"test/fixtures/direct-construction/dynamic-import.probe.ts",
];

const SCOPE: readonly string[] = [...BUSINESS_UDS_FILES, ...PROBE_SCOPE];

afterEach(() => {
	const verdict = judgeDirectConstruction({
		testPath: expect.getState().testPath ?? "<no-test-path>",
		count: takeDirectConstructions(),
		businessFiles: SCOPE,
	});
	if (!verdict.ok) throw new Error(verdict.message);
});
