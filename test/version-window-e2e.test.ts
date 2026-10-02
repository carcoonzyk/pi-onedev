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
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { satisfies } from "./support/semver.ts";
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

	it("真实 dev 基准恰为 ^1.0.0（恒为 1.0，不随宿主回退）", () => {
		expect(devDeps[PI_PKG]).toBe(PI_DEV_BASELINE);
	});

	it("真实 typebox 走 peer+dev 双落，且运行时 import 的确是 typebox", () => {
		expect(peers[TYPEBOX]).toBeDefined();
		expect(devDeps[TYPEBOX]).toBeDefined();
		const entry = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
		// 结构性核对（不是判据）：确认双落针对的确实是本仓运行时 import 的那个包。
		expect(entry).toMatch(/from "typebox"/);
	});

	it("🔴 反证：把真实 peer 上界改回 <1.0.0 后，同一判定必须判红", () => {
		expect(
			failureDetail(ID_PEER, {
				...pkg,
				peerDependencies: { ...peers, [PI_PKG]: ">=0.99.2 <1.0.0" },
			})
		).not.toBeNull();
	});

	it("🔴 反证：把真实 devDep 改回 ^0.99.2 后，同一判定必须判红", () => {
		expect(
			failureDetail(ID_DEV, {
				...pkg,
				devDependencies: { ...devDeps, [PI_PKG]: "^0.99.2" },
			})
		).not.toBeNull();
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
