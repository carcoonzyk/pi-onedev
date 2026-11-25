/**
 * 端到端：真实 package.json 满足双窗（pi-onedev#43）。
 *
 * 从 `version-window.test.ts` 拆出成独立文件：那边是"判定函数对夹具"的负控矩阵，
 * 这边是"判定函数对本仓真实 package.json"的自检，两者**判据对象不同**（合成夹具 vs
 * 真实文件），混在一个文件里会让"夹具全绿"读起来像"本仓也全绿"。拆开即自明。
 *
 * 关键点：正例与反证成对。正例说"真实配置合规"，反证说"把真实配置改回旧值，同一
 * 判定必红"——后者才是本文件的价值：前者恒绿也证明不了判据有鉴别力。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { satisfies } from "./support/semver.ts";
import {
	type SourceFiles,
	typeboxRuntimeOk,
	typeboxRuntimeReport,
} from "./support/typebox-runtime.ts";
import {
	PI_DEV_BASELINE,
	PI_PKG,
	failingChecks,
	versionWindowChecks as versionWindowChecksOf,
} from "./support/version-window.ts";

const TYPEBOX = "typebox";
const ID_PEER = "pkg.pi-peer-window";
const ID_DEV = "pkg.pi-dev-baseline";
const ID_HOST_DEPS = "pkg.host-modules-not-in-dependencies";

function failureDetail(id: string, pkg: unknown): string | null {
	const found = versionWindowChecksOf(pkg).find((c) => c.id === id);
	return found && !found.pass ? found.detail : null;
}

/** 真实 src/ 树（键 = 相对 src/ 根的 posix 路径，值 = 文件全文）。 */
function readSrcTree(): SourceFiles {
	const srcRoot = new URL("../src/", import.meta.url).pathname;
	const out: SourceFiles = {};
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith(".ts")) {
				out[relative(srcRoot, p).split("\\").join("/")] = readFileSync(p, "utf8");
			}
		}
	};
	walk(srcRoot);
	return out;
}

const ENTRY = "index.ts";

describe("端到端：本仓真实 package.json 满足双窗（防自身配置漂移）", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const peers = pkg.peerDependencies as Record<string, string>;
	const devDeps = pkg.devDependencies as Record<string, string>;

	it("真实 package.json 全绿（无判红项）", () => {
		expect(failingChecks(pkg)).toEqual([]);
	});

	it("真实 peer 区间确为 >=0.99.2 <2.0.0（floor 0.99.2 覆盖、上界含 1.0.0、排除 2.0.0）", () => {
		expect(satisfies("0.99.2", peers[PI_PKG])).toBe(true);
		expect(satisfies("1.0.0", peers[PI_PKG])).toBe(true);
		expect(satisfies("2.0.0", peers[PI_PKG])).toBe(false);
	});

	it("真实 dev 基准恰为脚手架基线（infra#46 前移，只前移不回退）", () => {
		expect(devDeps[PI_PKG]).toBe(PI_DEV_BASELINE);
	});

	it("真实 typebox 走 peer+dev 双落，且运行时 import 的确是 typebox", () => {
		expect(peers[TYPEBOX]).toBeDefined();
		expect(devDeps[TYPEBOX]).toBeDefined();
		// 结构性核对（不是判据）：确认双落针对的确实是本仓**运行时** import 的那个包。
		// pi-onedev#45：schema 层拆到 src/tool-params.ts / src/tools/*.ts 后，读面由
		// 单个入口文件聚合为整棵 src/，并加一条旧判据没有的能力——每处运行时
		// import 都必须从扩展入口可达（防孤儿 import 让门禁恒绿）。判据口径见
		// test/support/typebox-runtime.ts 模块头，逐条强度对比在下方反证里。
		const report = typeboxRuntimeReport(readSrcTree(), ENTRY);
		expect(report.importers.length).toBeGreaterThan(0); // 防空集恒真
		expect(report.orphans).toEqual([]);
		expect(typeboxRuntimeOk(report)).toBe(true);
	});

	it("🔴 反证：只剩 import type（编译期擦除）时，同一结构性核对必须判红", () => {
		const fixtures: SourceFiles = {
			[ENTRY]: 'export { tool } from "./tools/x.js";\n',
			"tools/x.ts": 'import type { Type } from "typebox";\nexport const tool = 1;\n',
		};
		const report = typeboxRuntimeReport(fixtures, ENTRY);
		expect(report.importers).toEqual([]); // 旧判据在此会因宽匹配而误判绿
		expect(typeboxRuntimeOk(report)).toBe(false);
	});

	it("🔴 反证：运行时 import typebox 落在入口不可达的孤儿文件时，必须判红", () => {
		const fixtures: SourceFiles = {
			[ENTRY]: 'export { tool } from "./tools/x.js";\n',
			"tools/x.ts": "export const tool = 1;\n",
			"tools/orphan.ts": 'import { Type } from "typebox";\nexport const dead = Type;\n',
		};
		const report = typeboxRuntimeReport(fixtures, ENTRY);
		expect(report.importers).toEqual(["tools/orphan.ts"]);
		expect(report.orphans).toEqual(["tools/orphan.ts"]);
		expect(typeboxRuntimeOk(report)).toBe(false);
	});

	it("🔴 反证：把真实 peer 上界改回 <1.0.0 后，同一判定必须判红", () => {
		expect(
			failureDetail(ID_PEER, {
				...pkg,
				peerDependencies: { ...peers, [PI_PKG]: ">=0.99.2 <1.0.0" },
			})
		).not.toBeNull();
	});

	it("🔴 反证：把真实 devDep 改回上一轮基准 ^1.0.0 / 兼容下界 ^0.99.2 后，同一判定必须判红", () => {
		// 全域枚举（两个旧基准都要红，不是抽样）：^1.0.0 是 infra#46 前的基准，
		// ^0.99.2 是兼容下界。基线只能前移，两者现在都属于“拿旧值当基准”。
		for (const stale of ["^1.0.0", "^0.99.2"]) {
			expect(
				failureDetail(ID_DEV, {
					...pkg,
					devDependencies: { ...devDeps, [PI_PKG]: stale },
				}),
				`devDep=${stale} 未被判红（旧基准不得静默放行）`
			).not.toBeNull();
		}
	});

	it("🔴 反证：把真实 typebox 塞进 dependencies 后，同一判定必须判红", () => {
		expect(
			failureDetail(ID_HOST_DEPS, {
				...pkg,
				dependencies: { ...(pkg as { dependencies?: object }).dependencies, [TYPEBOX]: "^1.3.0" },
			})
		).not.toBeNull();
	});
});
