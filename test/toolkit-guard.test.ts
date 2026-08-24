/**
 * ★ toolkit 自有守卫（三断言，DESIGN §3）。
 *
 * 本文件是 pi-ts-toolkit 的强制恢复集：retrofit 时若缺失或被篡改，
 * 将无条件恢复为模板版本（无需 force）。请勿手工改造本文件——
 * 它盯防的是"包还能不能被 pi 正确加载"这条底线：
 *   ① dist 入口可动态 import 且默认导出 register 函数；
 *   ② package.json 的 pi.extensions 指向真实存在的目录；
 *   ③ exports map "." 与 pi.extensions 目标解析到同一文件。
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rootUrl = new URL("..", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", rootUrl), "utf8")) as {
	exports: Record<string, string>;
	pi: { extensions: string[] };
};

const extDir = pkg.pi.extensions[0]; // 例如 "./dist"
const extEntry = `${extDir}/index.js`;
const entryUrl = new URL(extEntry, rootUrl);

describe("toolkit-guard", () => {
	it("① dist 入口可动态 import 且默认导出 register 函数", async () => {
		const mod = await import(entryUrl.href);
		expect(typeof mod.default).toBe("function");
	});

	it("② pi.extensions 指向真实存在的目录", () => {
		expect(existsSync(fileURLToPath(new URL(extDir, rootUrl)))).toBe(true);
	});

	it("③ exports '.' 与 pi.extensions 目标一致", () => {
		const exportUrl = new URL(pkg.exports["."], rootUrl);
		expect(exportUrl.href).toBe(entryUrl.href);
	});
});
