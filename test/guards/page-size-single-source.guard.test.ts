/**
 * 守卫：服务端单页上限只有一个事实源（pi-onedev#172 轮 2 / P2-4）。
 *
 * 病史：本票把 `PAGE_SIZE = 100` 搬进自称「唯一事实源」的 `runtime/paging.ts`，注释里还写着
 * 「见 issues/query.ts 的 ONEDEV_MAX_PAGE_SIZE」——而 `issues/query.ts` 里**另有一个**
 * `= 100` 字面量。两个名字指同一个服务端上限（OneDev `RestConstants.MAX_PAGE_SIZE`），
 * 复制成两份后，任何一处被改都不会有守卫发现（两处独立的 100 恰好相等，值断言看不出）。
 *
 * 判据形态（与仓库既有的「定义集 census」守卫同源，不是文本存在性断言）：
 *  1. **扫描域**：递归扫 `src/**\/*.ts`（生产事实域），不是手写单路径；
 *  2. **定义域**：`PAGE_SIZE` 的字面量定义恰好一处；`ONEDEV_MAX_PAGE_SIZE` 的定义恰好一处，
 *     且初始化式就是 **`PAGE_SIZE` 这个名字**（别名，不是副本）；
 *  3. **值域**：两个名字指向同一个绑定（= 同一个 100），消费者行为不变。
 *
 * 🔴 注释不算定义：census 前先剥掉行注释/块注释（本守卫的第一版就被自己文档里的示例
 * `export const ONEDEV_MAX_PAGE_SIZE = PAGE_SIZE` 撞红——那是**假阳性**，必须在判据里修掉，
 * 而不是去改源码的注释）。
 *
 * 🔴 变异自证：把 `issues/query.ts` 的别名改回 `export const ONEDEV_MAX_PAGE_SIZE = 100;`
 * （可编译、值与现在完全相同 ⇒ 纯行为断言抓不到）⇒ 本守卫红在第 2 条 census 上。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ONEDEV_MAX_PAGE_SIZE, clampPageLimit } from "../../src/issues/query.js";
import { PAGE_SIZE } from "../../src/runtime/paging.js";

const SRC = path.resolve(import.meta.dirname, "../../src");

function srcFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return srcFiles(full);
		return entry.name.endsWith(".ts") ? [full] : [];
	});
}

function rel(file: string): string {
	return path.relative(SRC, file).split(path.sep).join("/");
}

/** 去掉块注释与行注释（`https://` 里的 `//` 不算注释起点）。 */
function codeOf(file: string): string {
	return readFileSync(file, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const FILES = srcFiles(SRC);

describe("guard: 服务端单页上限单一事实源（pi-onedev#172 / P2-4）", () => {
	it("扫描域 == 生产事实域（递归 src，不是手写单路径）", () => {
		// 防空集恒真：扫不到文件不等于"全仓都合规"。
		expect(FILES.length).toBeGreaterThan(60);
		expect(FILES.map(rel)).toContain("runtime/paging.ts");
		expect(FILES.map(rel)).toContain("issues/query.ts");
	});

	it("PAGE_SIZE 的字面量定义恰好一处；ONEDEV_MAX_PAGE_SIZE 是 PAGE_SIZE 的别名", () => {
		const pageSizeDefs = FILES.filter((f) => /export const PAGE_SIZE\s*=\s*\d/.test(codeOf(f))).map(
			rel
		);
		expect(pageSizeDefs).toEqual(["runtime/paging.ts"]);

		// 缺陷形态（两份常量）：任何一处把上限重新写成字面量。
		const literalCopy = FILES.filter((f) =>
			/const ONEDEV_MAX_PAGE_SIZE\s*=\s*\d/.test(codeOf(f))
		).map(rel);
		expect(literalCopy).toEqual([]);

		// 别名形态：定义恰好一处，且初始化式/再导出指向 **PAGE_SIZE 这个名字**。
		const definitions = FILES.flatMap((f) => {
			const code = codeOf(f);
			const init = /(?:export\s+)?const ONEDEV_MAX_PAGE_SIZE\s*=\s*([^;\n]+)/.exec(code)?.[1];
			if (init !== undefined) return [{ file: rel(f), init: init.trim() }];
			const reExport = /export\s*\{[^}]*\b(PAGE_SIZE)\b\s+as\s+ONEDEV_MAX_PAGE_SIZE\b/.test(code);
			return reExport ? [{ file: rel(f), init: "PAGE_SIZE" }] : [];
		});
		expect(definitions).toEqual([{ file: "issues/query.ts", init: "PAGE_SIZE" }]);
	});

	it("值域同源：两名字是同一个上限，钳制行为不变", () => {
		expect(PAGE_SIZE).toBe(100);
		expect(ONEDEV_MAX_PAGE_SIZE).toBe(PAGE_SIZE);
		expect(clampPageLimit(1000)).toEqual({ limit: ONEDEV_MAX_PAGE_SIZE, clamped: true });
		expect(clampPageLimit(undefined).limit).toBe(ONEDEV_MAX_PAGE_SIZE);
	});
});
