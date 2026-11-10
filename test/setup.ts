/**
 * Vitest 全局夹具（pi-onedev#175 轮 6）：只做**收尾**，不再承载任何传输口径。
 *
 * ---------------------------------------------------------------------------
 * 病史（四轮 census 的终点）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里把 `process.env.PI_ONEDEV_TRANSPORT = "direct"` 钉给全部业务用例；轮 3 删除。
 * 轮 3/4/5 又用「beforeAll/beforeEach 采样 + 语法枚举 census」与「Proxy 运行时闸门 +
 * afterEach 结账」去守"没人再把传输钉回 direct"，reviewer 每轮换一种**等价写法**就绕过
 * （别名接收者 / 元素访问 / stubEnv / 整对象替换 / 命名空间自授权）。判据由写法决定，
 * 就永远有下一种写法 —— 四轮 `mutation_probes_passed: false`。
 *
 * 轮 6 换向：把被守的机制本身删掉。`src/client-factory.ts` 不再读 PI_ONEDEV_TRANSPORT
 * （工厂恒返回 UDS），于是"业务用例把传输钉成 direct"在语义上不可能发生，整族 census
 * 与闸门随之删除。剩下的传输归属判据是**行为**的（transport-defaults.guard：
 * 设 direct 仍返回 UDS）与**构造点计数**的（business-uds-transport.guard：只有
 * EXPLICIT_DIRECT_FILES 能 `new DirectOneDevClient`）。
 *
 * 本文件如今只负责：每个测试文件结束后收掉夹具创建的 sandbox（真实 JIT daemon，按所有权锁
 * 里的 pid；客户端先关，再杀 daemon）。
 */
import { afterAll } from "vitest";

import { disposeBusinessRuntime } from "./support/business-runtime-fixture.js";

afterAll(async () => {
	await disposeBusinessRuntime();
});
