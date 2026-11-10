import { defineConfig } from "vitest/config";

/**
 * 只做一件事：挂全局夹具（test/setup.ts，pi-onedev#175 的测试传输口径）。
 * 其余保持 Vitest 默认值——不引入第二套 include/exclude/环境语义。
 */
export default defineConfig({
	test: {
		setupFiles: ["test/setup.ts"],
	},
});
