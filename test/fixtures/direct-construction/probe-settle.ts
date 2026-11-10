/**
 * 探针专用结算（pi-onedev#175 轮 8 建，轮 9 跟进 fail-closed）。
 *
 * 为什么探针不能只用 `test/setup.ts`：真结算的范围是**受管业务清单**
 * （`BUSINESS_UDS_FILES`）。三条拼写探针不是业务回归，按设计**不在**那份清单里 —— 它们要证明的
 * 是"业务判据对任何拼写都生效"，所以这里把**探针自己**追加进业务范围（`PROBE_SCOPE`）。
 *
 * 复用的全是生产/真实件，没有第二套判据：
 *  - 账本：`src/runtime/direct-construction-census.ts` 的 `takeDirectConstructions()`；
 *  - 判据：`test/support/direct-construction-judge.ts` 的 `judgeDirectConstruction`；
 *  - 清单：`BUSINESS_UDS_FILES`（业务）+ `OUT_OF_SCOPE_DIRECT_FILES`（已声明范围外适配器）。
 *
 * 轮 9：`testPath` 不再兜底成 `"<no-test-path>"`（r8 W-1 的 fail-open 形状），拿不到就交给
 * 判据 fail-closed；范围外声明清单同样透传，于是 `declared-adapter.probe.ts` 绿、
 * `undeclared.probe.ts` 红 —— 两条负控都在**真子进程**里被执行。
 *
 * 探针配置把本文件排在 `test/setup.ts` **之后**注册（见 vitest.probe.config.ts）：vitest 的
 * `afterEach` 按注册序的**逆序**执行，于是本文件先读数（此时账本还没被真结算 drain 掉），
 * 拦住之后，真结算再把它看到的 0 放行 —— 两条路径都被执行到。
 */
import { afterEach, expect } from "vitest";

import { takeDirectConstructions } from "../../../src/runtime/direct-construction-census.js";
import { judgeDirectConstruction } from "../../support/direct-construction-judge.js";
import {
	BUSINESS_UDS_FILES,
	OUT_OF_SCOPE_DIRECT_FILES,
} from "../../support/transport-whitelists.js";

/** 探针的三种等价拼写（`declared-adapter` / `undeclared` 两条另有自己的声明语义）。 */
const PROBE_SCOPE = [
	"test/fixtures/direct-construction/alias-import.probe.ts",
	"test/fixtures/direct-construction/namespace-import.probe.ts",
	"test/fixtures/direct-construction/dynamic-import.probe.ts",
];

const SCOPE: readonly string[] = [...BUSINESS_UDS_FILES, ...PROBE_SCOPE];

afterEach(() => {
	const verdict = judgeDirectConstruction({
		testPath: expect.getState().testPath,
		count: takeDirectConstructions(),
		businessFiles: SCOPE,
		adapterFiles: Object.keys(OUT_OF_SCOPE_DIRECT_FILES),
	});
	if (!verdict.ok) throw new Error(verdict.message);
});
