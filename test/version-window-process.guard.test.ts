/**
 * 进程级版本窗守卫的**负控接线**守卫（pi-onedev#43）。
 *
 * `test/version-window.test.ts` 断言的是判定函数的返回值；本文件断言的是**真正的
 * 进程退出码**——`scripts/check-version-window.mjs` 对给定 package.json 夹具返回什么
 * exit。地图 infra#21 红线 1/7 要求证据是"缺陷态的退出码"，光有 vitest 的失败不够。
 *
 * 为什么夹具在运行时现写、而不是签入 `test/fixtures/`：签入的 JSON 一旦被手工改回
 * 正确值，守卫会静默恒绿且无人察觉；现写则夹具与断言同源，改一处两处一起变。
 *
 * 🔴 变异"已落地"的证明方式是**行为化**的：每条用例先断言夹具字段确实偏离了真实
 * package.json（否则变异没生效），再断言守卫对该夹具 exit≠0。两者缺一即作废——
 * 这正是 W0 实测出的"变异没生效却显示全绿会冒充成功"那类陷阱。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { PI_PKG } from "./support/version-window.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUARD = path.join(REPO_ROOT, "scripts/check-version-window.mjs");
const REAL_PKG = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
	peerDependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	dependencies?: Record<string, string>;
};

const tmp = mkdtempSync(path.join(tmpdir(), "pi-onedev-vw-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** 跑一次进程级守卫，返回真实退出码。 */
function runGuard(name: string, pkg: unknown): { status: number | null; out: string } {
	const file = path.join(tmp, `${name}.json`);
	writeFileSync(file, JSON.stringify(pkg, null, "\t"));
	const r = spawnSync(process.execPath, [GUARD, file], { encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const peer = (p: typeof REAL_PKG) => p.peerDependencies[PI_PKG];
const dev = (p: typeof REAL_PKG) => p.devDependencies[PI_PKG];

describe("进程级版本窗守卫（scripts/check-version-window.mjs）的退出码", () => {
	it("真实 package.json → exit 0 且输出 ALL GREEN（证明不是恒红）", () => {
		const r = runGuard("real", REAL_PKG);
		expect(r.status).toBe(0);
		expect(r.out).toContain("VERSION WINDOW: ALL GREEN");
	});

	it("🔴 变异 A · peer 上界改回 <1.0.0 → exit≠0", () => {
		const mutated = {
			...REAL_PKG,
			peerDependencies: { ...REAL_PKG.peerDependencies, [PI_PKG]: ">=0.99.2 <1.0.0" },
		};
		// 变异已落地（否则下面的 exit≠0 可能来自别的原因）
		expect(peer(mutated)).not.toBe(peer(REAL_PKG));
		const r = runGuard("mutation-a", mutated);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("VERSION WINDOW: HAS RED");
		expect(r.out).toContain("pkg.pi-peer-window");
	});

	it("🔴 变异 B · devDep 改 ^0.99.2 → exit≠0", () => {
		const mutated = {
			...REAL_PKG,
			devDependencies: { ...REAL_PKG.devDependencies, [PI_PKG]: "^0.99.2" },
		};
		expect(dev(mutated)).not.toBe(dev(REAL_PKG));
		const r = runGuard("mutation-b", mutated);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("VERSION WINDOW: HAS RED");
		expect(r.out).toContain("pkg.pi-dev-baseline");
	});

	it("🔴 变异 C · 宿主任定模块塞进 dependencies → exit≠0", () => {
		const mutated = {
			...REAL_PKG,
			dependencies: { ...(REAL_PKG.dependencies ?? {}), typebox: "^1.3.0" },
		};
		expect(mutated.dependencies?.typebox).toBeDefined();
		expect(REAL_PKG.dependencies?.typebox).toBeUndefined();
		const r = runGuard("mutation-c", mutated);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("VERSION WINDOW: HAS RED");
		expect(r.out).toContain("pkg.host-modules-not-in-dependencies");
	});

	it("🔴 变异 D · typebox 从 peer 拿掉（只剩 dev，宿主不提供）→ exit≠0", () => {
		const mutated = {
			...REAL_PKG,
			peerDependencies: Object.fromEntries(
				Object.entries(REAL_PKG.peerDependencies).filter(([name]) => name !== "typebox")
			),
		};
		expect(REAL_PKG.peerDependencies.typebox).toBeDefined();
		expect(mutated.peerDependencies.typebox).toBeUndefined();
		const r = runGuard("mutation-d", mutated);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("pkg.host-modules-peer-dev-dual");
	});

	it("🔴 垃圾输入（空对象）→ exit≠0（不得因为读不出字段就放行）", () => {
		const r = runGuard("garbage", {});
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("VERSION WINDOW: HAS RED");
	});

	it("🔴 无法解析的 JSON → exit 2（与「判红」区分开，别把读取失败算成合规）", () => {
		const file = path.join(tmp, "broken.json");
		writeFileSync(file, "{ not json");
		const r = spawnSync(process.execPath, [GUARD, file], { encoding: "utf8" });
		expect(r.status).toBe(2);
	});
});
