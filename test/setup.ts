/**
 * Vitest 全局夹具（pi-onedev#175 轮 3）：业务用例跑在**生产默认传输（UDS）**上。
 *
 * ---------------------------------------------------------------------------
 * 病史（reviewer R1/R2 连续两轮阻断的 P1-2）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里写过 `process.env.PI_ONEDEV_TRANSPORT = "direct"`，把约 200 条业务断言
 * 从生产默认传输上摘下来，再用一套"远程路径矩阵"补 UDS 业务等价。已批准文本
 * （决议 #165 §4 / 规划 §W5「现有业务测试注入真实 UDS 客户端与测试 daemon 复用，
 * **不为远程路径复制第二套业务断言**」）与地图裁决（pi-onedev#175 comment 9263）
 * 都排除这个形态，本轮已删除。
 *
 * 现在的分工：
 *  - 业务/工具/Codemode 用例 → `test/support/business-runtime-fixture.ts`（真 daemon + 真
 *    UDS + 假上游），断言一行都不用改写；
 *  - 传输适配器/差分/病因守卫 → 逐个文件显式声明 Direct，白名单与理由落在
 *    `test/guards/business-uds-transport.guard.test.ts`（那里的 census 会点名任何逃逸文件）。
 *
 * 本文件因此只剩两件事（都不碰"用哪条传输"这个生产事实）：
 *  1. **行为兜底**：`beforeAll` 用生产判据 `transportKind()` 校验默认传输仍是 `uds`。
 *     文本 census 只能看见它认识的语法；这里兜住"census 没覆盖到的写法在 setup.ts 里
 *     偷偷钉 direct"（reviewer R3 / P1-2 的逃逸面：`Object.assign` 形态当时 5 条守卫全绿）。
 *  2. 每个**测试文件**结束后收掉本文件创建的 sandbox（真实 JIT daemon，按所有权锁里的
 *     pid；客户端先关，再杀 daemon）。
 *
 * 为什么不做"每个用例复位环境桩"：既有注册面用例的习惯是"一次 setUp、多个 it 复用同一
 * 假上游与凭据"（`beforeAll` 起服务）。夹具的 `installBusinessEnv()` 只在需要时被调用，
 * 强行在 afterEach 全区复位会把这类用例的第二条 it 变成"没有配置"。需要隔离的用例自己
 * 调 `vi.unstubAllEnvs()`（本仓传输/Codemode 守卫一直如此）。
 */
import { afterAll, beforeAll } from "vitest";
import { transportKind } from "../src/client-factory.js";
import { disposeBusinessRuntime } from "./support/business-runtime-fixture.js";

beforeAll(() => {
	// 🔴 行为判据（不是文本匹配）：任何写法把全局传输钉成 direct，这里都必红。
	// 显式 direct 只允许出现在差分/适配器守卫的**用例作用域**内（beforeAll 之后才生效）。
	const kind = transportKind();
	if (kind !== "uds") {
		throw new Error(
			`pi-onedev 测试夹具：全局传输被判成 "${kind}" —— 业务回归必须跑在生产默认 UDS 上（决议 #165 §4 / 地图裁决 comment 9263）。显式 direct 只允许出现在差分/适配器守卫的用例作用域里。`
		);
	}
});

afterAll(async () => {
	await disposeBusinessRuntime();
});
