/**
 * Vitest 全局夹具（pi-onedev#175）：把**既有业务用例**的传输固定为 Direct。
 *
 * 为什么需要它：W5 起生产默认传输是 UDS（`makeClient()` 经 JIT daemon）。但既有 ~20 个
 * 工具层用例验的是**业务语义**（字段透传、query 语法、评论生命周期…），它们对着假 HTTP
 * 服务端跑；若跟着默认值走 UDS，就会为每个测试文件 spawn 一个真 daemon（非 hermetic、
 * 慢、且与"业务断言"无关）。规划 §W5 的纪律是"既有业务用例继续用 DirectOneDevClient
 * 对着假服务端跑"——本文件就是那句话的执行点，**不碰任何业务断言**。
 *
 * W5 自己的传输矩阵/守卫用 `vi.stubEnv("PI_ONEDEV_TRANSPORT", "")` 显式回到 UDS，
 * 所以"生产默认 = UDS"仍由 `test/guards/transport-defaults.guard.test.ts` 真实验证，
 * 不存在"测试里悄悄改默认值"的假绿。
 */
process.env.PI_ONEDEV_TRANSPORT = "direct";
