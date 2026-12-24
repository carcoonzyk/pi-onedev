#!/usr/bin/env node
/**
 * golden 快照生成器（pi-onedev#111）——`test/support/tool-surface-golden.json` 的**唯一**写入口。
 *
 * ---------------------------------------------------------------------------
 * 存在理由：手工重锚是事故来源，而且它**不会报错**
 * ---------------------------------------------------------------------------
 * `tool-surface-golden.json` 是逐字段全等快照。W4 集成时两条 lane 各改一块（`#46` 给 4 个工具
 * 加 `executeDigest`、`#98/#99` 改 `onedev_comment` 参数面），合并后必然失配，integrator 只能
 * **手工重锚**那一行（commit `a31d69c`）。手工改错不会报错：它把基线挪到一个错误值，守卫
 * 对着错误基线**永远绿**。这与 `#46` 治的「守卫被连根拔」同族——不是测试写错，是**基准被悄悄改掉**。
 * 故此后任何人都**不得手工编辑 golden**：要改就重跑本脚本（`npm run gen:golden`）。
 *
 * ---------------------------------------------------------------------------
 * 为什么在 Vite 的 SSR 变换里跑，而不是裸 `node`
 * ---------------------------------------------------------------------------
 * `executeDigest` 是 `Function.prototype.toString()` 的**运行时**事实，而运行时源码文本取决于
 * **加载环境**：vitest 用 Vite 的 SSR 变换加载模块，会把 import 绑定重写成
 * `__vite_ssr_import_0__.run(...)`，指纹随之改变（`test/support/tool-surface-snapshot.ts`
 * 头注「口径边界 N4b」）。裸 `node` 取到的是另一组值——本脚本实测裸 node 4 条指纹全不等。
 * 所以本脚本**不自己发明环境**，而是用 `vite.createServer().ssrLoadModule()` 走与守卫同一条
 * 变换管线：同一份 `collectToolSurface`、同一份 `dist/index.js`、同一套指数字节。
 * 若将来 Vite 变换语义变了，本脚本产出的 golden 会让守卫**响亮变红**（4 行全错），而不是静默漂移。
 *
 * ---------------------------------------------------------------------------
 * 为什么"脏树"里允许 golden 自身脏
 * ---------------------------------------------------------------------------
 * 其余任何未提交改动都可能把**半成品**当基线，必须拒绝。唯一的例外是 golden 自己：它是本
 * 脚本的**输出**，若连它脏都要拒绝，那本脚本永远修不了它天生要修的漂移（`#111` 负控轴 ③ 正是
 * "手工改坏一个 digest → 跑脚本 → 回绿"）。故脏树判据 = `git status` 里除 golden 外**任何**
 * 路径。工作流因此被固定为：**先提交源码 → 再重锚 golden → 再提交 golden**。
 *
 * ---------------------------------------------------------------------------
 * 四条硬约束（票里的验收轴，任何一条被削弱都必须先改票）
 * ---------------------------------------------------------------------------
 * ① 幂等：干净树上跑一次，`git diff --exit-code test/support/tool-surface-golden.json` 无输出；
 * ② 脏树拒绝（除 golden 自身，见上）；
 * ③ **禁止被 `gate.sh` / 任何自动化腿调用**——门禁自动改基线比手工改更危险；
 * ④ 负控：手工改坏 digest ⇒ 守卫红；再跑本脚本 ⇒ 回绿且 diff 只有那一行（脚本只修漂移、不夹带）。
 *
 * ---------------------------------------------------------------------------
 * 第五道约束（pi-onedev#211）：map ⇄ golden 的 action 枚举**交叉校验**，写盘之前
 * ---------------------------------------------------------------------------
 * 判决面（`{slot → leaf}` 的 24 行）住在 `src/tool-surface-map.ts`；本脚本是 golden 的
 * **唯一**写入口，所以"两份是否还说得上话"必须在这里回答，而不是等人眼对照（`#209`
 * resolution 13561 §2：由生成器与 golden 枚举交叉校验）。
 *
 * 方向是**单向**的（同决议末段）：golden（事实）→ map（判决）。本脚本**只读** map 做 census，
 * map 绝不回写 golden —— 本文件里只有一处 `writeFileSync`，它的入参恒为"从注册面采集并
 * 渲染出的字节"，与 map 无关。census 不一致 ⇒ 抛错（退出码 1）且 golden **零字节改动**：
 * 校验发生在 `writeFileSync` 之前，不是写完之后再抱怨。
 *
 * 被判的槽全集**从 golden 的 action 枚举派生**（`test/support/tool-surface-census.ts`），
 * 不是手写清单；本脚本判的是"将要落盘的那份字节"——先渲染、再解析回来、再派生、再对账，
 * 于是 biome 格式化或序列化若改动过结构，也逃不过这条腿。
 *
 * 退出码：0 = 写成功（含"逐字节未变"）｜1 = 采集/校验/格式化失败｜2 = 前置拒绝（基线不安全）。
 *
 * 选项（`--root` / `--out` 只供守卫测试注入合成夹具，正常使用不需要）：
 *   --root <dir>   以 <dir> 为"仓根"（默认本脚本所在仓）
 *   --out <path>   写到指定路径（默认 `<root>/test/support/tool-surface-golden.json`）
 *   --help
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 本脚本所在仓的根（--root 只影响"被检查的树"，不影响 biome 的配置文件来源）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** golden 相对仓根的位置（`--root` 夹具下同样相对于注入根）。 */
export const GOLDEN_REL = "test/support/tool-surface-golden.json";

const ENTRY_REL = "dist/index.js";
const SURFACE_REL = "dist/tool-surface.js";
const COLLECTOR_REL = "test/support/tool-surface-snapshot.ts";
/** 判决面（`{slot → leaf}`）与"golden → 槽全集"的派生器；两者只用不写。 */
const MAP_REL = "dist/tool-surface-map.js";
const CENSUS_REL = "test/support/tool-surface-census.ts";
const SRC_REL = "src";
const BIOME_REL = "node_modules/@biomejs/biome/bin/biome";
const BIOME_CONFIG_REL = "biome.json";

/**
 * 工作区脏路径（相对仓根）。`-z` 是 NUL 分隔、**不做引号转义**，所以带空格/中文的路径
 * 也能原样点名；重命名/复制条目的原始路径是紧随其后的第二个字段，必须跳过。
 * git 不可用 / 非仓库 ⇒ **抛错**（fail-closed：判不了干净就不许往下走）。
 */
export function gitDirtyPaths(root) {
	const r = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		cwd: root,
		encoding: "utf8",
	});
	if (r.error) throw new Error(`无法执行 git（${r.error.message}）：本脚本要求树在 git 版本控制下`);
	if (r.status !== 0)
		throw new Error(`git status 失败（exit ${r.status}）：${(r.stderr ?? "").trim()}`);
	const tokens = (r.stdout ?? "").split("\0").filter((t) => t.length > 0);
	const out = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const status = tokens[i].slice(0, 2);
		out.push(tokens[i].slice(3));
		// `R`/`C` 在 -z 下额外带一个"原路径"字段（不含状态前缀）。
		if (status[0] === "R" || status[0] === "C") i += 1;
	}
	return out;
}

/** `src/` 下最新的 `.ts`（用于判 dist 是否落后于源码）。无 `src/` ⇒ null。 */
function newestSource(root) {
	const dir = path.join(root, SRC_REL);
	if (!existsSync(dir)) return null;
	let best = null;
	const walk = (d) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".ts")) {
				const mtimeMs = statSync(full).mtimeMs;
				if (best === null || mtimeMs > best.mtimeMs) {
					best = { file: path.relative(root, full).split(path.sep).join("/"), mtimeMs };
				}
			}
		}
	};
	walk(dir);
	return best;
}

/**
 * 前置判断：只回答"这棵树的当前状态配不配当基线"，**不写任何东西**。
 * 返回 `{ ok, blockers:[{code,message,paths?}] }`；blockers 空 ⇔ ok。
 */
export function preflight({ root = REPO_ROOT } = {}) {
	const blockers = [];
	let dirty = [];
	try {
		dirty = gitDirtyPaths(root);
	} catch (e) {
		blockers.push({ code: "NO_GIT", message: e.message });
	}
	// 唯一的脏树豁免：golden 自身（见文件头「为什么脏树里允许 golden 自身脏」）。
	const tolerated = new Set([GOLDEN_REL]);
	for (const p of dirty) {
		if (tolerated.has(p)) continue;
		blockers.push({ code: "DIRTY_TREE", message: `工作区有未提交改动：${p}`, paths: [p] });
	}
	const entry = path.join(root, ENTRY_REL);
	for (const rel of [ENTRY_REL, SURFACE_REL]) {
		if (!existsSync(path.join(root, rel)))
			blockers.push({
				code: "NO_BUILD",
				message: `缺少编译产物 ${rel}：先跑 \`npm run build\`（用过期/缺失的 dist 重锚 = 把错误基线钉死）`,
			});
	}
	if (existsSync(entry)) {
		const newest = newestSource(root);
		if (newest !== null && newest.mtimeMs > statSync(entry).mtimeMs) {
			blockers.push({
				code: "STALE_DIST",
				message: `dist 落后于源码（${newest.file} 比 ${ENTRY_REL} 新）：先跑 \`npm run build\` 再重锚`,
				paths: [newest.file],
			});
		}
	}
	return { ok: blockers.length === 0, blockers };
}

/** biome 可执行入口：从**本脚本所在仓**解析（夹具树里没有 node_modules）。 */
function biomeBin() {
	const bin = path.join(REPO_ROOT, BIOME_REL);
	if (!existsSync(bin))
		throw new Error(
			`缺少 ${BIOME_REL}：golden 的排版由 biome 决定，缺它就无法产出逐字节稳定的文件`
		);
	return bin;
}

/**
 * 确定性序列化：`JSON.stringify` + biome（配置**钉死**在本仓 `biome.json`，与输出路径无关）。
 * 为什么非要过 biome：已提交的 golden 是 biome 格式化后的形态（短标量数组被折成一行），
 * 直接 `JSON.stringify` 写出去会与仓库里的字节不同 ⇒ 每次重锚都产生无关 diff，幂等轴直接破。
 */
function renderGolden(snapshot) {
	const raw = `${JSON.stringify(snapshot, null, "\t")}\n`;
	const r = spawnSync(
		process.execPath,
		[
			biomeBin(),
			"format",
			`--stdin-file-path=${path.join(REPO_ROOT, GOLDEN_REL)}`,
			`--config-path=${path.join(REPO_ROOT, BIOME_CONFIG_REL)}`,
		],
		{ input: raw, encoding: "utf8" }
	);
	if (r.status !== 0)
		throw new Error(`biome format 失败（exit ${r.status}）：${(r.stderr ?? "").trim()}`);
	if (r.stdout.length === 0) throw new Error("biome format 输出为空（fail-closed）");
	return r.stdout;
}

/**
 * 第五道约束的判据本体：**将要落盘的字节** → 槽全集 → 与 map 双向对账。
 *
 * 四个缺口（`unmapped` / `ghost` / `orphanLeaves` / `duplicated`）任一非空即抛错，
 * 于是"golden 出现未归位槽"与"map 出现幽灵槽"两个方向都在**写盘之前**拦下。
 */
function assertCensus(text, map, census) {
	const slots = census.goldenSlotIds(JSON.parse(text));
	const verdict = map.slotCensus(slots);
	if (map.censusOk(verdict)) return;
	const gaps = [
		`unmapped=${JSON.stringify(verdict.unmapped)}`,
		`ghost=${JSON.stringify(verdict.ghost)}`,
		`orphanLeaves=${JSON.stringify(verdict.orphanLeaves)}`,
		`duplicated=${JSON.stringify(verdict.duplicated)}`,
		`quotaViolations=${JSON.stringify(verdict.quotaViolations)}`,
	].join(" ");
	throw new Error(
		`map 与 golden 的 action 枚举不一致（${verdict.derivedCount} 槽 / map ${verdict.mappedCount} 槽）：${gaps} —— 先修 src/tool-surface-map.ts 的 {slot → leaf}，不要动 golden（golden 只能由本脚本写）`
	);
}

/**
 * 真 import 编译产物、复用守卫同一条采集器 —— 走 Vite 的 SSR 变换（见文件头）。
 * 用后即 `server.close()`：本脚本是一次性维护工具，不留后台 watcher。
 */
async function collect(root) {
	const { createServer } = await import("vite");
	const server = await createServer({
		root,
		logLevel: "error",
		optimizeDeps: { noDiscovery: true, include: [] },
		server: { middlewareMode: true, hmr: false },
	});
	try {
		const collector = await server.ssrLoadModule(`/${COLLECTOR_REL}`);
		const surface = await server.ssrLoadModule(`/${SURFACE_REL}`);
		const map = await server.ssrLoadModule(`/${MAP_REL}`);
		const census = await server.ssrLoadModule(`/${CENSUS_REL}`);
		const snapshot = await collector.collectToolSurface(
			pathToFileURL(path.join(root, ENTRY_REL)).href
		);
		return { snapshot, collector, surface, map, census };
	} finally {
		await server.close();
	}
}

/** 采集 → 校验（非空壳 / 顺序即契约）→ 渲染。任何一步不对都在**写盘之前**抛错。 */
async function buildGolden(root) {
	const { snapshot, collector, surface, map, census } = await collect(root);
	const problems = collector.snapshotProblems(snapshot);
	if (problems.length > 0) throw new Error(`采集到的快照不合法：${problems.join("; ")}`);
	const expected = [...surface.EXPECTED_ONEDEV_TOOLS];
	const names = snapshot.tools.map((t) => t.name);
	// 顺序是契约（`#44` 分页守卫已证）：注册序必须与真相源逐位相等，禁止 sort 后再比。
	if (names.length !== expected.length || names.some((n, i) => n !== expected[i])) {
		throw new Error(`注册序与 EXPECTED_ONEDEV_TOOLS 不一致：实际 ${names.join(",")}`);
	}
	const text = renderGolden(snapshot);
	assertCensus(text, map, census);
	return { text, count: snapshot.tools.length };
}

function parseArgs(argv) {
	const opts = { root: REPO_ROOT, out: null, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--help") {
			opts.help = true;
		} else if (a === "--root" || a === "--out") {
			const v = argv[i + 1];
			if (v === undefined) throw new Error(`${a} 缺少取值`);
			opts[a.slice(2)] = path.resolve(v);
			i += 1;
		} else {
			throw new Error(`未知参数 ${a}（--help 看用法）`);
		}
	}
	return opts;
}

function report(blockers) {
	for (const b of blockers) console.error(`GOLDEN: REFUSED[${b.code}] —— ${b.message}`);
	console.error(`GOLDEN: HAS RED —— ${blockers.length} 条前置拒绝，未写任何文件（基线不安全）`);
}

async function main(argv) {
	const opts = parseArgs(argv);
	if (opts.help) {
		console.log("用法：node scripts/gen-tool-surface-golden.mjs [--root <dir>] [--out <path>]");
		return 0;
	}
	const target = opts.out ?? path.join(opts.root, GOLDEN_REL);
	const pre = preflight({ root: opts.root });
	if (!pre.ok) {
		report(pre.blockers);
		return 2;
	}
	const { text, count } = await buildGolden(opts.root);
	const previous = existsSync(target) ? readFileSync(target, "utf8") : null;
	writeFileSync(target, text);
	const rel = path.relative(opts.root, target).split(path.sep).join("/");
	if (previous === text) {
		console.log(`GOLDEN: UNCHANGED ${rel}（${count} 个工具，逐字节相同）`);
	} else {
		console.log(`GOLDEN: WROTE ${rel}（${count} 个工具，${Buffer.byteLength(text, "utf8")} 字节）`);
	}
	console.log("GOLDEN: OK");
	return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (e) {
		console.error(`GOLDEN: FAILED —— ${e instanceof Error ? e.message : String(e)}`);
		process.exitCode = 1;
	}
}
