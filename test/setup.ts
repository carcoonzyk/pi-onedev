/**
 * Vitest 全局夹具（pi-onedev#175 轮 2 修订）：把**既有业务用例**的传输固定为 Direct。
 *
 * ## 这是一次**显式修订**，不是对规划原文的执行
 *
 * 施工规划 §W5 与决议 #165 §4 的原文是：「现有业务测试使用真实 UDS 客户端与测试 daemon
 * 复用」/「现有业务测试通过注入真实 UDS 客户端与测试 daemon 复用，不为远程路径复制第二套
 * 业务断言」。上一轮本文件（和施工报告）把一个**不存在**的说法——"规划 §W5 纪律：既有业务
 * 用例继续用 Direct"——当成了依据（fresh reviewer R1 / P1-2 判定为虚假引用，已撤回）。
 *
 * 轮 2 的选择是**显式修订**（reviewer 给的第二条路），理由与代价都写在这里，并已同步到
 * pi-onedev#175 的评论：
 *
 *  - 约 35 个既有用例文件直接 `new DirectOneDevClient(...)` 对着各自进程内的假 HTTP 服务端
 *    跑；它们验的是**业务语义**（query 语法、字段透传、评论生命周期、错误信封…）。把传输
 *    换成 UDS 意味着每个文件都要起真 daemon + 真 config/socket（~1s/文件），而这些断言对
 *    传输毫无鉴别力——代价是非 hermetic、慢、且把"业务回归"和"传输回归"耦成同一个红。
 *  - 传输等价由**独立的一层**背书，且这一层真的会在传输坏掉时红：
 *    ① `test/tool-transport-matrix.test.ts`：真 daemon + 同一假上游，四工具多动作（读/写/
 *       错误信封）的返回文本与 HTTP 请求序列**逐条**与 Direct 相等；
 *    ② `test/guards/transport-defaults.guard.test.ts`：默认 UDS、无静默回退、零-op 预检；
 *    ③ `test/guards/tool-cancellation.guard.test.ts`：四工具 + 三个 Codemode 导出的取消贯通。
 *  - **代价（明确挂账）**：约 900 条业务用例不经过生产默认传输。任何"只在 UDS 路径上出现"
 *    的业务差异，只能由 ① 的矩阵发现；矩阵没覆盖到的动作组合没有 UDS 侧业务断言。
 *    这条挂账在 #175 留痕，后续若要收口，按文件分批把 `makeClient` 消费者切到共享 daemon。
 *
 * W5 自己的传输矩阵/守卫用 `vi.stubEnv("PI_ONEDEV_TRANSPORT", "")` 显式回到 UDS，
 * 所以"生产默认 = UDS"仍由 `test/guards/transport-defaults.guard.test.ts` 真实验证，
 * 不存在"测试里悄悄改默认值"的假绿。
 */
process.env.PI_ONEDEV_TRANSPORT = "direct";
