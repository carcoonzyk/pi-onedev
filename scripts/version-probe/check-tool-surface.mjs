#!/usr/bin/env node
/**
 * 双窗**工具注册面**自测（pi-onedev#43）—— 本票的产品级检查。
 *
 * 插件本体就是 OneDev 集成工具（11 个 `onedev_*` 工具）。类型编过不等于工具面
 * 完好：工具名被改名、被摘掉、`label`/`execute` 丢失，tsc 都不会报。
 * `test/smoke.test.ts` 只覆盖本仓构建产物（devDep 基准 1.0）；本探针把同一断言
 * 放到**每个矩阵版本的沙箱里**，对 0.99.2 与 1.0.0 两版宿主各核一次。
 *
 * 判据全在**运行时行为**上：真的 import 编译产物、真的调用默认导出、把真的
 * `registerTool` 定义收进数组，再与名单做双向集合比对（漏注册 + 意外多出）。
 * 没有一处是对源码文本的 grep / `toContain`。
 *
 * 用法：node check-tool-surface.mjs <编译产物 out/index.js>
 * 退出码：注册面与名单精确一致 → 0；不一致 / 加载失败 → 1。
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const entry = process.argv[2];
if (!entry) {
	console.error("用法：node check-tool-surface.mjs <编译产物 index.js>");
	process.exit(2);
}

const mod = await import(pathToFileURL(entry).href);
// 名单与入口同目录（out/index.js 与 out/tool-surface.js 是同一次 tsc 的输出）。
const surfaceMod = await import(
	pathToFileURL(path.join(path.dirname(entry), "tool-surface.js")).href
);

const { EXPECTED_ONEDEV_TOOLS, diffToolSurface, toolSurfaceOk } = surfaceMod;
if (typeof mod.default !== "function") {
	console.error(`✗ ${entry} 的默认导出不是函数（实际 ${typeof mod.default}）`);
	process.exit(1);
}
if (!Array.isArray(EXPECTED_ONEDEV_TOOLS) || EXPECTED_ONEDEV_TOOLS.length === 0) {
	console.error("✗ 工具名单为空或非数组（防空集恒真：无法比对）");
	process.exit(1);
}

/** 收集注册面：只实现本插件真正调用到的成员，其余一律缺失（缺失即意外使用）。 */
const defs = [];
const commands = [];
const fakeApi = {
	registerTool(def) {
		defs.push(def);
	},
	// 这一行同时是一份**声明**：本插件对宿主扩展 API 的依赖恰好是这两个成员。
	// pi-onedev#176 起 `/onedev-doctor` 是 registerCommand 注册的**用户命令**（不是工具）。
	registerCommand(name, options) {
		commands.push({ name, options });
	},
};

mod.default(fakeApi);

const names = defs.map((d) => d.name);
const diff = diffToolSurface(names);

// 用户命令面也核一次（#176）：恰好一个 onedev-doctor，且它没有混进工具面。
const commandNames = commands.map((c) => c.name);
if (commandNames.length !== 1 || commandNames[0] !== "onedev-doctor") {
	console.error(`✗ 用户命令面不一致：期望 ["onedev-doctor"]，实际 ${JSON.stringify(commandNames)}`);
	process.exit(1);
}
if (typeof commands[0].options?.handler !== "function") {
	console.error("✗ /onedev-doctor 缺少 handler（命令不可执行）");
	process.exit(1);
}

// 名单之外，label / execute 缺失也要抓——它们是工具可用的前提。
const incomplete = defs.filter(
	(d) => typeof d.label !== "string" || typeof d.execute !== "function"
);

if (!toolSurfaceOk(diff) || incomplete.length > 0) {
	console.error(
		`✗ 工具面不一致：missing=${JSON.stringify(diff.missing)} unexpected=${JSON.stringify(diff.unexpected)} incomplete=${JSON.stringify(incomplete.map((d) => d.name))}`
	);
	process.exit(1);
}

console.log(
	`TOOL SURFACE: GREEN (${names.length} 个工具，与名单精确一致：${names.join(", ")}) + 1 个用户命令（${commandNames[0]}）`
);
process.exit(0);
