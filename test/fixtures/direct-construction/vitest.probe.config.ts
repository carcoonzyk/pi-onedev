/**
 * 探针专用 vitest 配置（pi-onedev#175 轮 7）。
 *
 * `test/guards/direct-construction.guard.test.ts` 用**真子进程**跑这里的探针文件，断言
 * 的是 vitest 的**退出码**——于是「`test/setup.ts` 的 afterEach 真的会拦」不再是自述，
 * 而是被执行过的事实。探针文件名是 `*.probe.ts`（不是 `*.test.ts`），主套件默认的
 * include 不会收集它们；只有本配置会把它们当用例跑。
 */
import * as path from "node:path";
import { defineConfig } from "vitest/config";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

export default defineConfig({
	test: {
		root: REPO_ROOT,
		include: ["test/fixtures/direct-construction/*.probe.ts"],
		setupFiles: [path.join(REPO_ROOT, "test/setup.ts")],
	},
});
