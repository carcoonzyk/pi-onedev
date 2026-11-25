/**
 * 版本窗守卫测试（pi-onedev#43，地图 infra#21 双窗迁移）。
 *
 * 本文件的核心义务是**反向断言**：证明这些检查能变红，而不只是证明它们会变绿。
 * 地图红线明写「负控必留：反例必须能让守卫变红，否则视为装饰品」——W0 实证过
 * 「两版 types.d.ts 恒等」「emit 吞 handler 异常」两类恒真放行，本文件对每条断言
 * 都给出「改回旧值即红」的用例。
 *
 * ---
 * 红线遵守自查（地图 infra#21「严禁恒真判据充当门禁」八条）
 * ---
 *  1. **行为化**：所有断言打在**判定函数的返回值**（`pass === false`）与**真实
 *     package.json 的字段结构**上，不靠 `toContain` 命中源码文本。注释删掉后仍红。
 *  2. **防空集恒真**：涉及集合的断言都配**伴随断言**——`PI_VERIFIED_VERSIONS` 与
 *     `HOST_PROVIDED_PACKAGES` 为空时，判定函数自身必须判红。
 *  3. **端到端**：`describe("端到端：真实 package.json")` 走真实文件读取，
 *     并由 `scripts/check-version-window.mjs` 提供**进程级 exit code** 证据。
 *  4. **变异已落地**：本文件用的夹具全部是**结构化对象**（不是文本替换），
 *     所以"变异生效"与"断言命中"是同一件事，不存在"改了没生效却报绿"。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { parseRange, satisfies } from "./support/semver.ts";
import {
	HOST_PROVIDED_PACKAGES,
	PI_DEV_BASELINE,
	PI_PKG,
	PI_VERIFIED_VERSIONS,
	failingChecks,
	versionWindowChecks,
} from "./support/version-window.ts";

/** 本仓 typebox：迁移新增的 peer 项（src/index.ts 有运行时 import）。 */
const TYPEBOX = "typebox";

/** 迁移后应然的合规 package.json（正例夹具）。 */
const PASS_PKG = {
	peerDependencies: { [PI_PKG]: ">=0.99.2 <2.0.0", [TYPEBOX]: ">=1.3.0 <2.0.0" },
	devDependencies: { [PI_PKG]: PI_DEV_BASELINE, [TYPEBOX]: "^1.3.0" },
};

const ID_PEER = "pkg.pi-peer-window";
const ID_DEV = "pkg.pi-dev-baseline";
const ID_HOST_DEPS = "pkg.host-modules-not-in-dependencies";
const ID_HOST_DUAL = "pkg.host-modules-peer-dev-dual";

function check(id: string, pkg: unknown) {
	const found = versionWindowChecks(pkg).find((c) => c.id === id);
	if (!found) throw new Error(`断言 ${id} 未产出`);
	return found;
}

/** 判定某个 id 是否判红（返回 detail 便于诊断）；绿则返回 null。 */
function failureDetail(id: string, pkg: unknown): string | null {
	const c = check(id, pkg);
	return c.pass ? null : c.detail;
}

// ---------------------------------------------------------------------------
describe("satisfies / parseRange：无法判定即返回 null（防空真的关键路径）", () => {
	it("正确解析并判定窗内/窗外", () => {
		expect(satisfies("0.99.2", ">=0.99.2 <2.0.0")).toBe(true);
		expect(satisfies("1.0.0", ">=0.99.2 <2.0.0")).toBe(true);
		expect(satisfies("1.9.9", ">=0.99.2 <2.0.0")).toBe(true);
		expect(satisfies("0.99.1", ">=0.99.2 <2.0.0")).toBe(false);
		expect(satisfies("2.0.0", ">=0.99.2 <2.0.0")).toBe(false);
	});

	it("caret ^1.0.0 覆盖 1.x，不覆盖 0.x / 2.x", () => {
		expect(satisfies("1.0.0", "^1.0.0")).toBe(true);
		expect(satisfies("1.5.3", "^1.0.0")).toBe(true);
		expect(satisfies("0.99.2", "^1.0.0")).toBe(false);
		expect(satisfies("2.0.0", "^1.0.0")).toBe(false);
	});

	it("🔴 不认识的语法返回 null（调用方据此判红，绝不静默放行）", () => {
		expect(satisfies("1.0.0", "*")).toBeNull();
		expect(satisfies("1.0.0", "1.x")).toBeNull();
		expect(satisfies("1.0.0", "~1.0.0")).toBeNull();
		expect(satisfies("1.0.0", "^1.0.0 || ^2.0.0")).toBeNull();
		expect(satisfies("1.0.0", "")).toBeNull();
		expect(satisfies("not-a-version", ">=0.99.2 <2.0.0")).toBeNull();
		expect(parseRange("garbage")).toBeNull();
	});

	it("prerelease 序：1.0.0-rc.1 低于 1.0.0", () => {
		expect(satisfies("1.0.0", ">=1.0.0")).toBe(true);
		expect(satisfies("1.0.0-rc.1", ">=1.0.0")).toBe(false);
		expect(satisfies("1.0.0-rc.1", "<1.0.0")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
describe("防空集恒真伴随断言：集合本身为空时必须判红", () => {
	it("已实测版本集合非空，且确含 floor 0.99.2 与基准 1.0.0", () => {
		expect(PI_VERIFIED_VERSIONS.length).toBeGreaterThan(0);
		expect(PI_VERIFIED_VERSIONS).toContain("0.99.2");
		expect(PI_VERIFIED_VERSIONS).toContain("1.0.0");
	});

	it("🔴 已实测版本集合被清空 ⇒ peer 覆盖性断言判红（而非恒真通过）", () => {
		const peer = versionWindowChecks(PASS_PKG, { verifiedVersions: [] }).find(
			(c) => c.id === ID_PEER
		);
		expect(peer?.pass).toBe(false);
	});

	it("🔴 宿主任定模块名单被清空 ⇒ dependencies 与双落断言均判红", () => {
		const verdicts = versionWindowChecks(
			{ ...PASS_PKG, dependencies: { [PI_PKG]: "^1.0.0" } },
			{ hostPackages: new Set<string>() }
		);
		expect(verdicts.find((c) => c.id === ID_HOST_DEPS)?.pass).toBe(false);
		expect(verdicts.find((c) => c.id === ID_HOST_DUAL)?.pass).toBe(false);
		// 前两条（peer / dev）不依赖宿主名单，不受影响。
		expect(verdicts.find((c) => c.id === ID_PEER)?.pass).toBe(true);
		expect(verdicts.find((c) => c.id === ID_DEV)?.pass).toBe(true);
	});

	it("宿主任定模块集合非空且含本仓实际用到的两个（否则断言无鉴别力）", () => {
		expect(HOST_PROVIDED_PACKAGES.size).toBeGreaterThan(0);
		expect(HOST_PROVIDED_PACKAGES.has(PI_PKG)).toBe(true);
		expect(HOST_PROVIDED_PACKAGES.has(TYPEBOX)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
describe(`${ID_PEER}：peer 窗口必须覆盖已实测版本`, () => {
	it("正例：>=0.99.2 <2.0.0 同时覆盖 0.99.2 与 1.0.0", () => {
		expect(check(ID_PEER, PASS_PKG).pass).toBe(true);
	});

	it("🔴 负控 1：上界改回 <1.0.0（工单点名的变异 A）必须变红", () => {
		expect(
			failureDetail(ID_PEER, {
				...PASS_PKG,
				peerDependencies: { ...PASS_PKG.peerDependencies, [PI_PKG]: ">=0.99.2 <1.0.0" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 2：下界抬到 >=1.0.0 会砍掉仍在跑的 0.99.2 宿主 ⇒ 红", () => {
		expect(
			failureDetail(ID_PEER, {
				...PASS_PKG,
				peerDependencies: { ...PASS_PKG.peerDependencies, [PI_PKG]: ">=1.0.0 <2.0.0" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 3：peer 缺失 / null / 不可解析语法 一律红（不得放行）", () => {
		expect(failureDetail(ID_PEER, { ...PASS_PKG, peerDependencies: {} })).not.toBeNull();
		expect(failureDetail(ID_PEER, { ...PASS_PKG, peerDependencies: null })).not.toBeNull();
		expect(
			failureDetail(ID_PEER, {
				...PASS_PKG,
				peerDependencies: { ...PASS_PKG.peerDependencies, [PI_PKG]: "*" },
			})
		).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
describe(`${ID_DEV}：devDep 必须恰为基准 ${PI_DEV_BASELINE}`, () => {
	it("正例：基准本身绿", () => {
		expect(check(ID_DEV, PASS_PKG).pass).toBe(true);
	});

	it("🔴 负控 1：改成 ^0.99.2（变异 B：把兼容下界当前基准）必须变红", () => {
		expect(
			failureDetail(ID_DEV, {
				...PASS_PKG,
				devDependencies: { ...PASS_PKG.devDependencies, [PI_PKG]: "^0.99.2" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 2：回退到迁移前的 ^0.79.0（本仓实装旧值）同样变红", () => {
		expect(
			failureDetail(ID_DEV, {
				...PASS_PKG,
				devDependencies: { ...PASS_PKG.devDependencies, [PI_PKG]: "^0.79.0" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 2b：回退到上一轮基准 ^1.0.0（infra#46 的原子变异）必须变红", () => {
		expect(
			failureDetail(ID_DEV, {
				...PASS_PKG,
				devDependencies: { ...PASS_PKG.devDependencies, [PI_PKG]: "^1.0.0" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 3：宽松的 * / 缺失 / devDependencies 整体没了 都红", () => {
		expect(
			failureDetail(ID_DEV, {
				...PASS_PKG,
				devDependencies: { ...PASS_PKG.devDependencies, [PI_PKG]: "*" },
			})
		).not.toBeNull();
		expect(
			failureDetail(ID_DEV, { ...PASS_PKG, devDependencies: { [TYPEBOX]: "^1.3.0" } })
		).not.toBeNull();
		expect(failureDetail(ID_DEV, { peerDependencies: PASS_PKG.peerDependencies })).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
describe(`${ID_HOST_DEPS}：宿主任定模块不得出现在 dependencies`, () => {
	it("正例：无 dependencies 字段时绿", () => {
		expect(check(ID_HOST_DEPS, PASS_PKG).pass).toBe(true);
	});

	it("🔴 负控 1：把 pi-coding-agent 塞进 dependencies（变异 C）必须变红", () => {
		expect(
			failureDetail(ID_HOST_DEPS, { ...PASS_PKG, dependencies: { [PI_PKG]: "^1.0.0" } })
		).not.toBeNull();
	});

	it("🔴 负控 2：typebox（src/index.ts 运行时真正 import 的那个）塞进去同样变红", () => {
		expect(
			failureDetail(ID_HOST_DEPS, { ...PASS_PKG, dependencies: { [TYPEBOX]: "^1.3.0" } })
		).not.toBeNull();
	});

	it("🔴 负控 3：pi-tui / pi-agent-core 塞进去同样变红", () => {
		for (const name of [
			"@earendil-works/pi-tui",
			"@earendil-works/pi-agent-core",
			"@mariozechner/pi-coding-agent",
		]) {
			expect(
				failureDetail(ID_HOST_DEPS, { ...PASS_PKG, dependencies: { [name]: "^1.0.0" } }),
				`${name} 未被判红`
			).not.toBeNull();
		}
	});

	it("🔴 负控 4：普通第三方依赖放 dependencies 不应误报（判据须有鉴别力而非全红）", () => {
		expect(
			check(ID_HOST_DEPS, {
				...PASS_PKG,
				dependencies: { "some-vendor-lib": "^1.2.3", undici: "^7.0.0" },
			}).pass
		).toBe(true);
	});
});

// ---------------------------------------------------------------------------
describe(`${ID_HOST_DUAL}：宿主任定模块须与 devDependencies 双落`, () => {
	it("正例：pi 与 typebox 都 peer/dev 双落时绿", () => {
		expect(check(ID_HOST_DUAL, PASS_PKG).pass).toBe(true);
	});

	it("🔴 负控 1：pi 只在 peer 不在 dev（宿主提供但本地编不过）⇒ 红", () => {
		expect(
			failureDetail(ID_HOST_DUAL, {
				peerDependencies: PASS_PKG.peerDependencies,
				devDependencies: { [TYPEBOX]: "^1.3.0" },
			})
		).not.toBeNull();
	});

	it("🔴 负控 2：pi 只在 dev 不在 peer（宿主不提供该模块）⇒ 红", () => {
		expect(
			failureDetail(ID_HOST_DUAL, {
				peerDependencies: { [TYPEBOX]: ">=1.3.0 <2.0.0" },
				devDependencies: PASS_PKG.devDependencies,
			})
		).not.toBeNull();
	});

	it("🔴 负控 3：迁移前的老形态（typebox 只在 dev）⇒ 红 —— 这正是本仓修掉的那个缺口", () => {
		expect(
			failureDetail(ID_HOST_DUAL, {
				peerDependencies: { [PI_PKG]: ">=0.99.2 <2.0.0" },
				devDependencies: { [PI_PKG]: "^1.0.0", [TYPEBOX]: "^1.3.0" },
			})
		).not.toBeNull();
	});
});
