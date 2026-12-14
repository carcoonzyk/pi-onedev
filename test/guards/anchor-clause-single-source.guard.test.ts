/**
 * 守卫：父锚点谓词 `any "Parent Issue" matching (P#N)` 的**全仓单一事实源**（pi-onedev#226）。
 *
 * 病史：`pi-onedev#221` 把 `parentAnchorClause`（`src/issues/ready-query.ts`）定为唯一事实源，
 * 但 `src/issues/topology.ts` 的 `anchor()` + `childQuery`（`onedev_issue get_sub_issues`
 * 读路径）仍是同一 DSL 子句的第二份生产者。两者字节可等价 ⇒ 行为测试恒绿；`#221` 的
 * `probeProblems` 只在「frontier 产出的 query 字符串」上比对，域看不见读路径的**源码** ⇒
 * 改一处漏另一处不会红。
 *
 * 判据（实现与 `test/support/anchor-clause-census.ts` 同源，这里只做接线与反证）：
 *   1. 扫描域 = 全仓源码（src + scripts + test 的 `.ts` / `.mjs`，递归仓库根，不手写单路径）；
 *   2. 生产域（非 `test/**`）的父锚点字面量生产者只允许唯一事实源函数体内那一个；
 *      其余任何站点 ⇒ `anchor-clause-not-single-source:<rel>:<line>` 点名；
 *   3. 读路径真的消费了唯一事实源：`directChildren` 发出去的 query 与
 *      `parentAnchorClause(...)` **逐字节相等**（接线证明，不是文本存在性断言）。
 *
 * 每条反证都配能编译的旧锚点写法，证明判据不是恒绿。
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { parentAnchorClause } from "../../src/issues/ready-query.js";
import { directChildren } from "../../src/issues/topology.js";
import {
	ANCHOR_CLAUSE_PROBLEM,
	ANCHOR_SINGLE_SOURCE,
	anchorClauseSites,
	anchorClauseViolations,
	anchorViolationLine,
	repoSourceFiles,
} from "../support/anchor-clause-census.js";
import { startFakeIssues } from "../support/fake-issues-server.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PROJECT = "demo/proj";

const FILES = repoSourceFiles(REPO_ROOT);
const SITES = anchorClauseSites(FILES);
const VIOLATIONS = anchorClauseViolations(FILES);

describe("guard: 父锚点谓词的全仓单源 census（pi-onedev#226）", () => {
	it("扫描域 == 全仓源码域（递归仓库根 .ts/.mjs，不是手写单路径）", () => {
		const rels = FILES.map((f) => f.rel);
		// 防空集恒真 + 多目录域的在场证明（事实源 / 读路径 / 前沿 / 脚本 / 测试都在域内）。
		expect(FILES.length).toBeGreaterThanOrEqual(300);
		for (const probe of [
			"src/issues/ready-query.ts",
			"src/issues/topology.ts",
			"src/issues/frontier-walk.ts",
			"scripts/smoke.mjs",
			"test/ready-query.test.ts",
		])
			expect(rels).toContain(probe);
	});

	it("全仓站点：生产域只有唯一事实源那一处，测试域期望值确实被扫到（不瞎）", () => {
		const producers = SITES.filter((s) => !s.testDomain);
		expect(producers).toHaveLength(1);
		expect(producers[0]?.rel).toBe(ANCHOR_SINGLE_SOURCE.rel);
		expect(producers[0]?.enclosingFunction).toBe(ANCHOR_SINGLE_SOURCE.fn);
		expect(producers[0]?.canonical).toBe(true);
		const testSites = SITES.filter((s) => s.testDomain);
		expect(testSites.length).toBeGreaterThanOrEqual(6);
		expect(new Set(testSites.map((s) => s.rel)).size).toBeGreaterThanOrEqual(3);
	});

	it("生产域 census 零违规（违规 = 唯一事实源函数体外的任何同形字面量）", () => {
		expect(VIOLATIONS.map(anchorViolationLine)).toEqual([]);
	});

	it("🔴 反证 · 在 topology.ts 手抄旧锚点（anchor + childQuery）⇒ 红并点名 file:line", () => {
		const handCopied = [
			"function anchor(scope: { projectPath: string; number: number }): string {",
			'\treturn `"Project" is ${qv(scope.projectPath)} and "Number" is ${qv(String(scope.number))}`;',
			"}",
			"function childQuery(scope: { projectPath: string; number: number }): string {",
			'\treturn `any "Parent Issue" matching (${anchor(scope)})`;',
			"}",
		].join("\n");
		const violations = anchorClauseViolations([
			{ rel: "src/issues/topology.ts", text: handCopied },
		]);
		expect(violations.map(anchorViolationLine)).toEqual([
			`${ANCHOR_CLAUSE_PROBLEM}:src/issues/topology.ts:5`,
		]);
	});

	it("🔴 反证 · 同形字面量落到任何其它生产文件也点名（域不是单文件白名单）", () => {
		const violations = anchorClauseViolations([
			{
				rel: "src/issues/project.ts",
				text: 'const q = `any "Parent Issue" matching ("Project" is ${p} and "Number" is ${n})`;',
			},
		]);
		expect(violations.map(anchorViolationLine)).toEqual([
			`${ANCHOR_CLAUSE_PROBLEM}:src/issues/project.ts:1`,
		]);
	});

	it("🔴 反证 · 唯一事实源文件里函数体外的字面量同样点名（豁免是函数级，不是文件级）", () => {
		const leaked = [
			'const leaked = `any "Parent Issue" matching (${p})`;',
			"export function parentAnchorClause(projectPath: string, number: number): string {",
			'\treturn `any "Parent Issue" matching ("Project" is ${qv(projectPath)} and "Number" is ${qv(String(number))})`;',
			"}",
		].join("\n");
		const sites = anchorClauseSites([{ rel: ANCHOR_SINGLE_SOURCE.rel, text: leaked }]);
		expect(sites.map((s) => ({ line: s.line, canonical: s.canonical }))).toEqual([
			{ line: 1, canonical: false },
			{ line: 3, canonical: true },
		]);
		expect(
			anchorClauseViolations([{ rel: ANCHOR_SINGLE_SOURCE.rel, text: leaked }]).map(
				anchorViolationLine
			)
		).toEqual([`${ANCHOR_CLAUSE_PROBLEM}:${ANCHOR_SINGLE_SOURCE.rel}:1`]);
	});

	it("测试域同形字面量是消费者（期望值）：被 census 看见，但不进生产违规", () => {
		const src = [
			{
				rel: "test/zz-expect.ts",
				text: 'expect(q).toBe(\'any "Parent Issue" matching ("Project" is "p" and "Number" is "1")\');',
			},
		];
		expect(
			anchorClauseSites(src).map((s) => ({
				rel: s.rel,
				testDomain: s.testDomain,
				canonical: s.canonical,
			}))
		).toEqual([{ rel: "test/zz-expect.ts", testDomain: true, canonical: false }]);
		expect(anchorClauseViolations(src)).toEqual([]);
	});

	it("读路径接线：directChildren 的 query 与 parentAnchorClause 逐字节相等", async () => {
		const srv = await startFakeIssues({
			issues: [
				{ id: 1, number: 42, title: "parent", state: "Open", projectPath: PROJECT },
				{ id: 2, number: 43, title: "child", state: "Open", projectPath: PROJECT },
			],
			links: [{ id: 1, sourceId: 1, targetId: 2, specId: 1 }],
		});
		try {
			const kids = await directChildren(srv.cli, { projectPath: PROJECT, number: 42 }, 5);
			expect(kids.map((k) => k.number)).toEqual([43]);
			expect(srv.queries[0]).toBe(parentAnchorClause(PROJECT, 42));
		} finally {
			await srv.close();
		}
	});
});
