/**
 * 探针专用 vitest 配置（pi-onedev#175 轮 7 建，轮 8 调整 setup 次序）。
 *
 * `test/guards/direct-construction.guard.test.ts` 用**真子进程**跑这里的探针，断言的是
 * vitest 的**退出码**——于是"结算真的会拦"不再是自述，而是被执行过的事实。
 *
 * setupFiles 的次序是判据的一部分：vitest 的 `afterEach` 按**注册序的逆序**执行
 * （实测：`--config` 里把本文件排在后面会让它先跑），所以
 *  1. `test/setup.ts` —— **真**结算：范围就是 `BUSINESS_UDS_FILES`，探针不在其中 ⇒ 放行；
 *  2. `probe-settle.ts` —— 真实账本 + 真实判据 + 受管业务清单，只把三条拼写探针追加进范围。
 * 两者都在同一批探针上执行：先跑的那个（本文件里的 probe-settle）负责读数并拦截，
 * 后跑的真结算负责证明"清单外放行"。于是同一次运行同时证明两件事。
 *
 * 探针文件名是 `*.probe.ts`（不是 `*.test.ts`），主套件默认的 include 不会收集它们；
 * 只有本配置会把它们当用例跑。
 */
import * as path from "node:path";
import { defineConfig } from "vitest/config";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

export default defineConfig({
	test: {
		root: REPO_ROOT,
		include: ["test/fixtures/direct-construction/*.probe.ts"],
		setupFiles: [
			path.join(REPO_ROOT, "test/setup.ts"),
			path.join(REPO_ROOT, "test/fixtures/direct-construction/probe-settle.ts"),
		],
	},
});
