/**
 * 模块说明符提取（pi-onedev#174 轮 2 / W-3；供 census 守卫复用）。
 *
 * ---------------------------------------------------------------------------
 * 为什么不是 `from "undici"` 这种文本正则
 * ---------------------------------------------------------------------------
 * 守卫的判据是「谁让某个包进了运行时」，而把包加载进来至少有三条等价写法：
 *   import x from "undici" | import("undici") | require("undici") | export * from "undici"
 * 上一版只匹配第一种的双引号形态，于是 `import("undici")`、`require("undici")`、
 * `from 'undici'` 全部逃逸（reviewer 轮 1 / W-3）——守卫看起来还在，鉴别力却有洞。
 *
 * 本模块不做完整 JS 解析：说明符在语法上一定是「`import`/`export … from`/`require(`
 * 前缀 + 引号字符串」，锚定这几类前缀既能覆盖真实逃逸面，也不会把注释（调用方先剥离）
 * 或不相干的字符串当成导入。子路径（`pkg/sub`）算同一包，`pkg-other` 不算。
 */
export interface SourceFileLike {
	rel: string;
	text: string;
}

/** 说明符的引号形态：单引号 / 双引号 / 无插值模板字面量。 */
const FORMS: readonly RegExp[] = [
	/\bimport\s*["'`]([^"'`]+)["'`]/g, // import "m"（纯副作用）
	/\bimport\s+(?:type\s+)?[^"'`;]{0,400}?\bfrom\s*["'`]([^"'`]+)["'`]/g, // import x from "m"
	/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g, // import("m")
	/\bexport\s+(?:type\s+)?[^"'`;]{0,400}?\bfrom\s*["'`]([^"'`]+)["'`]/g, // export … from "m"
	/\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g, // require("m")
];

/** 一段源码里的全部模块说明符。 */
export function moduleSpecifiers(text: string): Set<string> {
	const out = new Set<string>();
	for (const form of FORMS) {
		form.lastIndex = 0;
		for (const match of text.matchAll(form)) {
			const specifier = match[1];
			if (specifier !== undefined && specifier.length > 0) out.add(specifier);
		}
	}
	return out;
}

/** 该说明符是否在加载 `pkg`（含子路径；`pkg-other` 不算）。 */
export function loadsPackage(specifier: string, pkg: string): boolean {
	return specifier === pkg || specifier.startsWith(`${pkg}/`);
}

/** 域内**哪些文件**加载了 `pkg`（census 的消费者枚举）。 */
export function filesLoadingPackage(pkg: string, files: readonly SourceFileLike[]): string[] {
	const hits: string[] = [];
	for (const file of files) {
		for (const specifier of moduleSpecifiers(file.text)) {
			if (loadsPackage(specifier, pkg)) {
				hits.push(file.rel);
				break;
			}
		}
	}
	return hits;
}
