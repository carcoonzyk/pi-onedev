/**
 * Vitest 全局夹具（pi-onedev#175 轮 5）：业务用例跑在**生产默认传输（UDS）**上。
 *
 * ---------------------------------------------------------------------------
 * 病史（reviewer R1/R2/R3/R4 连续阻断的传输口径）
 * ---------------------------------------------------------------------------
 * 轮 1/2 在这里写过 process.env.PI_ONEDEV_TRANSPORT = "direct"，把业务断言从生产默认
 * 传输上摘下来；轮 3 已按地图裁决（#175 comment 9263 / 决议 #165 §4）删除。
 * 轮 3/4 的兜底是**一次 beforeAll 采样** + 一套**语法枚举** census，reviewer 每轮换一种
 * 等价写法就绕过（r1/r3/r4 三连 mutation_probes_passed: false）：
 *   (a) 采样点：pin 挪进 beforeEach（或任何 beforeAll 之后生效的钩子）+ 别名接收者
 *       （const e = process.env; Object.assign(e, …)）⇒ 7/7 全绿；
 *   (b) 取值分类：源码文本 includes("direct") 大小写敏感，而生产 transportKind() 是
 *       trim+toLowerCase ⇒ vi.stubEnv("PI_ONEDEV_TRANSPORT","DIRECT") 白逃。
 *
 * 轮 5 的换向（不是再加一种语法分支）：
 *  1. **采样点从 beforeAll 移到 beforeEach**：每个用例开始都按**生产判据**校验默认传输；
 *  2. **运行时闸门**（test/support/transport-pin-gate.ts）在文件求值前装上：任何接收者、
 *     任何 API、任何时机的写入都被记账，结账在 afterEach —— 与钩子注册次序无关；
 *  3. 显式 opt-out 只给差分/默认值守卫（allowExplicitTransportSwitch，用例级作用域，
 *     白名单双向对账在 test/guards/transport-pin-gate.guard.test.ts）。
 *
 * 本文件还负责：每个测试文件结束后收掉夹具创建的 sandbox（真实 JIT daemon，按所有权锁
 * 里的 pid；客户端先关，再杀 daemon）。
 */
import { afterAll, afterEach, beforeEach } from "vitest";
import { transportKind } from "../src/client-factory.js";
import { disposeBusinessRuntime } from "./support/business-runtime-fixture.js";
import {
	drainTransportPinViolations,
	formatTransportPinViolations,
	installTransportPinGate,
	resetTransportPinAllowance,
} from "./support/transport-pin-gate.js";

// 🔴 必须在**任何用例文件求值之前**装上（setupFiles 早于 test 文件）：之后任何对
// PI_ONEDEV_TRANSPORT 的写入（赋值/assign/defineProperty/Reflect.set/stubEnv/整替对象）
// 都会经过同一层记录陷阱。这是"任何接收者形态"的唯一可靠覆盖方式。
installTransportPinGate();

beforeEach(() => {
	// 🔴 采样点 = 每个用例开始。读的是**结果状态**（生产谓词），因此与"谁用哪种写法写的"无关。
	// 文件级 beforeAll 只采样一次，pin 在其后生效就全绿 —— reviewer R4 / M-3 的反例。
	const kind = transportKind();
	if (kind !== "uds") {
		throw new Error(
			`pi-onedev 测试夹具：全局传输被判成 "${kind}" —— 业务回归必须跑在生产默认 UDS 上（决议 #165 §4 / 地图裁决 comment 9263）。显式 direct 只允许在差分/适配器守卫的用例作用域里（allowExplicitTransportSwitch）。`
		);
	}
});

afterEach(() => {
	// 🔴 结账：闸门记的是**写入**而不是"当前状态"，所以"钉了再复原"也躲不过。
	const pins = drainTransportPinViolations();
	resetTransportPinAllowance();
	if (pins.length > 0) {
		throw new Error(
			`pi-onedev 测试夹具：本用例把全局传输钉成了非 UDS（生产默认 = uds）。
业务回归必须跑在真 UDS 上；差分/适配器守卫请用 allowExplicitTransportSwitch() 声明作用域。
${formatTransportPinViolations(pins)}`
		);
	}
});

afterAll(async () => {
	await disposeBusinessRuntime();
});
