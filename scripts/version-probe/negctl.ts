/**
 * 负控探针（negctl）—— **必须恒红**，用来证明矩阵能检出坏类型。
 *
 * 工单验收明写「负控必留：反例必须能让矩阵变红，否则视为装饰品」。若某个版本的
 * negctl 意外编译通过，说明该版本的 tsc 根本没在真正检查探针（配置写错、文件
 * 没被 include、或探针被跳过）——此时矩阵的"全绿"毫无意义，必须立刻判红。
 *
 * 本文件故意引用 `ExtensionAPI` 上不存在的成员：任何版本下都应是 TS2339/TS2551。
 * 它不参与仓内构建（`tsconfig.json` 只 include `src`），只由
 * `scripts/check-version-matrix.sh` 在沙箱里以"预期失败"方式调用。
 *
 * 🔴 不得加 `@ts-expect-error`：那会把负控变成恒绿，正是本文件要防的事。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function bad(api: ExtensionAPI): void {
	api.thisMemberDoesNotExistIn0992Or1000();
}
