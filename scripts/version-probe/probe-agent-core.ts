/**
 * 探针 ②：`pi-agent-core` 子路径面 —— **矩阵的鉴别力来源**。
 *
 * 为什么必须单独一层：探针 ① 的扩展 API 面在 0.99.2 与 1.0.0 间**逐字节相同**
 * （`dist/core/extensions/types.d.ts` md5 恒为 `a8b486dca94ea69927fda10a7849d7bc`，
 * 本票已在两个隔离沙箱里对实装两版独立复核）。扩展面单独跑必然两遍恒等、
 * 零鉴别力——只跑扩展面等于没有矩阵。只有本文件探的子路径在两版间**真实收缩**：
 *
 *   0.99.2  exports: . | ./node | ./harness/context | ./experimental/pico3 | …
 *   1.0.0   exports: . | ./package.json
 *
 * 即：0.99.2 编译通过（子路径存在）⇒ GREEN；1.0.0 报 TS2307（子路径已移除）⇒ RED。
 *
 * 🔴 本文件必须**顶层安装** `pi-agent-core` 才能解析：它在 pi-coding-agent 里是
 * 嵌套依赖，嵌套时 TS 的 exports 解析不参与 → 两版都报 TS2307 → 矩阵看不出差异。
 * 矩阵脚本对每个沙箱显式顶层装它，并由 `distinct` 反向断言守护
 * （顶层安装缺失 → 两版同红 → 无鉴别力 → 矩阵判红）。
 *
 * 本仓自身 `src/` 零 import 它，故它**不进本仓 devDependencies**（不为不消费的
 * 依赖背包；knip 会判 unused dependency 而红）。只在矩阵沙箱里临时安装。
 *
 * 反向断言纪律：本文件在 0.99.2 必须 GREEN、在 1.0.0 必须 RED（原因码 TS2307）。
 */
import { getTelemetryContext } from "@earendil-works/pi-agent-core/harness/context";

export const probe = getTelemetryContext;
