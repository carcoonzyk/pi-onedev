/**
 * 抽屉词面判据的**来源解析**（pi-onedev#220）——`scripts/lint-surface.mjs` 的 P4 与
 * `test/guards/leaf-wording.guard.test.ts` 共用这一处，保证「判据从哪来」只有一份答案。
 *
 * ---------------------------------------------------------------------------
 * 为什么是「解析」而不是「实现」
 * ---------------------------------------------------------------------------
 * R1–R4 的词表（`SCENT_VERBS`：现役 **70** = 中文 42 + 英文 28）、阈值与黑名单只住在
 * `pi-app-drawer/src/scent.ts`（框架侧唯一常量，pi-app-drawer#45/#93）。插件侧**禁止复制或
 * 局部覆盖**（票面纪律 + 抽屉报错原文），所以本仓只回答两个问题：
 *   ① 抽屉检出在哪；
 *   ② 怎么把它的 `.ts` 判据源码载进本进程。
 *
 * ---------------------------------------------------------------------------
 * 为什么载 `src/` 而不是 `dist/`
 * ---------------------------------------------------------------------------
 * `scent.ts` 内部 `import "./scent-r1.js"`，而 Node 的原生类型剥离**不会**把 `.js` 说明符回落到
 * 同名 `.ts`（infra#54 评论 13716 的生态约束）。`pi-ts-toolkit#53` 的解法是只认抽屉的
 * `dist/`（验将上线的那份字节），代价是本仓门禁要求抽屉**已构建**；`pi-log-hub` 的解法是用
 * `registerHooks` 补 `.js → .ts` 这一跳，直接判抽屉源码。本仓取后者：叶级词面不该让「抽屉有没有
 * npm run build 过」变成自己的前置失败面，而 `dist` 与 `src` 的语义差异只体现在
 * `executeDigest` 这类运行时指纹上（与本判据无关）。
 *
 * 解析不到 ⇒ **抛错**（调用方按 `SURFACE: INPUT RED` / 测试失败处理）：
 * 「判据缺席」与「判据没跑」一样是假绿，绝不留静默跳过分支。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 抽屉判据源（相对抽屉仓根）：`scentOf` + 词表常量，唯一事实源。 */
export const DRAWER_SRC_REL = join("src", "scent.ts");

/**
 * 同族仓（`PLUIN/` 下并列的兄弟仓）里找抽屉：用 git 的 **common dir** 定位真实仓根，
 * 故任何 worktree（`/mnt/tmp/lanes/<lane>`）都解析到同一处，不硬编码工作站绝对路径。
 */
function familyDrawer(root) {
	try {
		const common = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}
		).trim();
		if (common === "") return undefined;
		return join(dirname(dirname(common)), "pi-app-drawer");
	} catch {
		return undefined;
	}
}

/**
 * 抽屉检出候选（顺序即优先级）：`--drawer` → `$PI_APP_DRAWER_ROOT` → 同族兄弟仓 →
 * 同父目录 → 本仓 `node_modules` → 用户安装目录。返回**第一个真的有 `src/scent.ts`** 的候选；
 * 一个都没有 ⇒ `undefined`（由调用方判红，不返回「空判据」）。
 */
export function locateDrawer(root, explicit) {
	const family = familyDrawer(root);
	const candidates = [
		explicit,
		process.env.PI_APP_DRAWER_ROOT,
		family,
		resolve(root, "..", "pi-app-drawer"),
		join(root, "node_modules", "pi-app-drawer"),
		join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-app-drawer"),
	];
	const tried = [];
	for (const candidate of candidates) {
		if (typeof candidate !== "string" || candidate === "") continue;
		const scent = join(candidate, DRAWER_SRC_REL);
		tried.push(scent);
		if (existsSync(scent)) return candidate;
	}
	return undefined;
}

/** 候选清单的可读回显（判红时报「试过哪些」，别只说一句「找不到」）。 */
export function drawerCandidatesHint(root) {
	const family = familyDrawer(root);
	return [
		"--drawer <dir>",
		"$PI_APP_DRAWER_ROOT",
		family ?? "<git common dir 旁无 pi-app-drawer>",
		resolve(root, "..", "pi-app-drawer"),
	].join(" / ");
}

/** 已注册过 `.js → .ts` 回落钩子的抽屉根（幂等：同一进程里 P4 与守卫各调一次也只装一次）。 */
const hooked = new Set();

/**
 * 载入抽屉的 `scentOf`（返回 `{ module, path }`；调用方只该用 `module.scentOf`）。
 * 判据模块缺 `scentOf` ⇒ 抛（契约变更必须响，不许降级成「没判据就先过」）。
 */
export async function loadDrawerScent(drawerRoot) {
	if (typeof process.features.typescript !== "string") {
		throw new Error(
			`当前 Node 不能直接 import .ts（v${process.versions.node}；需 ≥22.18 或 --experimental-strip-types）——抽屉判据载不进来`
		);
	}
	if (!hooked.has(drawerRoot)) {
		const prefix = pathToFileURL(drawerRoot).href;
		registerHooks({
			resolve(specifier, context, nextResolve) {
				const parent = context.parentURL ?? "";
				if (specifier.startsWith(".") && specifier.endsWith(".js") && parent.startsWith(prefix)) {
					const absolute = resolve(dirname(fileURLToPath(parent)), specifier);
					const sibling = absolute.replace(/\.js$/, ".ts");
					if (!existsSync(absolute) && existsSync(sibling)) {
						return {
							url: pathToFileURL(sibling).href,
							shortCircuit: true,
							format: "module-typescript",
						};
					}
				}
				return nextResolve(specifier, context);
			},
		});
		hooked.add(drawerRoot);
	}
	const path = join(drawerRoot, DRAWER_SRC_REL);
	const module = await import(pathToFileURL(path).href);
	if (typeof module.scentOf !== "function") {
		throw new Error(`${path} 没有导出 scentOf（抽屉判据契约变了？）`);
	}
	return { module, path };
}
