/**
 * 守卫：golden 快照生成器（pi-onedev#111）——**唯一写入口**的四条硬约束。
 *
 * 为什么生成器本身要进守卫：`test/support/tool-surface-golden.json` 是逐字段全等快照，
 * 手工重锚错了**不会报错**（它把基线挪到错误值，守卫对着错误基线永远绿）。所以"怎么重锚"
 * 必须和"重锚成什么"一样受约束：
 *   ① 幂等：干净树跑一次 ⇒ 文件**逐字节不变**（不是"语义相等"）；
 *   ② 脏树拒绝：除 golden 自身外任何未提交改动 ⇒ 拒跑并**点名路径**；
 *   ③ 负控：手工改坏一个 `executeDigest` ⇒ 守卫红且**只**红那一处；再跑脚本 ⇒ 回绿，
 *      `git diff --numstat` 恰好 `1/1`（脚本只修漂移、不夹带）；
 *   ④ 禁止进门的门禁腿：`gate.sh` 任何一条腿都不许调用它（门禁自动改基线比手工改更危险）。
 *
 * 判据形态：全部落在**真子进程 + 真字节 + 真 git** 上——在临时合成仓（真 `git init`、
 * 真 `dist/` 拷贝、真 vite 采集）里跑真 CLI，断言退出码、文件字节、`git numstat`、
 * 以及 `diffToolSurfaceSnapshot` 的**路径级**差异。没有一处是"源码里出现某个字符串"。
 */
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import {
	GOLDEN_REL,
	REPO_ROOT,
	gitDirtyPaths,
	preflight,
} from "../../scripts/gen-tool-surface-golden.mjs";
import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
} from "../support/tool-surface-snapshot.js";

const SCRIPT = path.join(REPO_ROOT, "scripts/gen-tool-surface-golden.mjs");
const committedGolden = readFileSync(path.join(REPO_ROOT, GOLDEN_REL), "utf8");
const GIT_ID = ["-c", "user.email=guard@example.invalid", "-c", "user.name=golden-guard"];
const dirs: string[] = [];

/** 真执行一个命令，返回 `{status, stdout, stderr}`（不抛错：退出码本身就是判据）。 */
function sh(cmd: string, args: string[], cwd: string) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** 跑生成器 CLI（真子进程，与人工 `npm run gen:golden` 同一条代码路径）。 */
function runGenerator(root: string) {
	return sh(process.execPath, [SCRIPT, "--root", root], root);
}

/**
 * 合成仓：真 `git init` + 真 `src/` + 真 `dist/` 拷贝 + `typebox` 符号链接（dist 只依赖它）。
 * 拷贝顺序 src→dist 保证 dist 的 mtime 不早于 src（否则会误触"dist 落后于源码"）。
 */
function makeFixture({ withDist = true } = {}): string {
	const root = mkdtempSync(path.join(tmpdir(), "pi-onedev-golden-"));
	dirs.push(root);
	cpSync(path.join(REPO_ROOT, "src"), path.join(root, "src"), { recursive: true });
	cpSync(
		path.join(REPO_ROOT, "test/support/tool-surface-snapshot.ts"),
		path.join(root, "test/support/tool-surface-snapshot.ts")
	);
	// 同形生产：census 派生器（golden → 槽全集）是 #211 交叉校验腿的一半，夹具必须带上它，
	// 否则生成器在夹具里会因"缺模块"而不是因"判据"失败 —— 那是夹具缺陷，不是判据。
	cpSync(
		path.join(REPO_ROOT, "test/support/tool-surface-census.ts"),
		path.join(root, "test/support/tool-surface-census.ts")
	);
	cpSync(path.join(REPO_ROOT, GOLDEN_REL), path.join(root, GOLDEN_REL));
	mkdirSync(path.join(root, "node_modules"), { recursive: true });
	symlinkSync(
		path.join(REPO_ROOT, "node_modules/typebox"),
		path.join(root, "node_modules/typebox")
	);
	if (withDist) cpSync(path.join(REPO_ROOT, "dist"), path.join(root, "dist"), { recursive: true });
	writeFileSync(path.join(root, ".gitignore"), "node_modules/\ndist/\n");
	expect(sh("git", ["init", "-q"], root).status).toBe(0);
	expect(sh("git", ["add", "-A"], root).status).toBe(0);
	expect(sh("git", [...GIT_ID, "commit", "-qm", "fixture"], root).status).toBe(0);
	return root;
}

function goldenBytes(root: string): string {
	return readFileSync(path.join(root, GOLDEN_REL), "utf8");
}

/** 把 golden 里**第一个** `executeDigest` 改成全 0（只动值，不动排版）。 */
function corruptFirstDigest(root: string): string {
	const before = goldenBytes(root);
	const after = before.replace(
		/"executeDigest": "[0-9a-f]{64}"/,
		`"executeDigest": "${"0".repeat(64)}"`
	);
	expect(after, "夹具失效：没找到可改坏的 executeDigest").not.toBe(before);
	writeFileSync(path.join(root, GOLDEN_REL), after);
	return after;
}

afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 与守卫同环境（vitest/Vite SSR）采集真实注册面：负控的"实际值"基准。 */
const actual: ToolSurfaceSnapshot = await collectToolSurface(
	new URL("../../dist/index.js", import.meta.url).href
);

describe("轴②/前置：脏树拒绝的判据本身（preflight 机制面）", () => {
	it("干净合成仓 ⇒ ok，无 blocker", () => {
		const root = makeFixture();
		expect(preflight({ root })).toEqual({ ok: true, blockers: [] });
	});

	it("有未提交改动 ⇒ DIRTY_TREE 且**逐路径点名**；golden 自身脏被豁免", () => {
		const root = makeFixture();
		writeFileSync(path.join(root, "notes-half-finished.md"), "# 半成品\n");
		writeFileSync(path.join(root, GOLDEN_REL), corruptFirstDigest(root));
		const result = preflight({ root });
		expect(result.ok).toBe(false);
		expect(result.blockers.map((b: { code: string }) => b.code)).toEqual(["DIRTY_TREE"]);
		expect(result.blockers[0].paths).toEqual(["notes-half-finished.md"]);
		// 豁免是**精确**的：golden 不在脏名单判据里（否则轴③自相矛盾）。
		expect(gitDirtyPaths(root).sort()).toEqual([GOLDEN_REL, "notes-half-finished.md"].sort());
	});

	it("缺 dist ⇒ NO_BUILD（用缺失/过期产物重锚等于把错误基线钉死）", () => {
		const root = makeFixture({ withDist: false });
		const codes = preflight({ root }).blockers.map((b: { code: string }) => b.code);
		expect(codes).toEqual(["NO_BUILD", "NO_BUILD"]);
	});

	it("dist 落后于源码 ⇒ STALE_DIST 且点名落后文件", () => {
		const root = makeFixture();
		const future = new Date(Date.now() + 60_000);
		utimesSync(path.join(root, "src/issues/query.ts"), future, future);
		const result = preflight({ root });
		expect(result.ok).toBe(false);
		expect(result.blockers).toEqual([
			expect.objectContaining({ code: "STALE_DIST", paths: ["src/issues/query.ts"] }),
		]);
	});
});

describe("轴①/⑤：干净树上幂等 + 产出顺序即契约", () => {
	it("跑一次 ⇒ exit 0，golden 逐字节不变，且与已提交的 golden 完全相同", () => {
		const root = makeFixture();
		const before = goldenBytes(root);
		const r = runGenerator(root);
		expect(r.stderr, `stderr=${r.stderr}`).toBe("");
		expect(r.status).toBe(0);
		expect(goldenBytes(root)).toBe(before);
		// 不是"和夹具自己比"：夹具里的 golden 就是仓库里那份，产出必须与它逐字节相等。
		expect(goldenBytes(root)).toBe(committedGolden);
		expect(r.stdout).toContain("GOLDEN: UNCHANGED");
		expect(r.stdout.trimEnd().split("\n").at(-1)).toBe("GOLDEN: OK");
		// 再跑一次仍逐字节不变（幂等），且 git 侧零噪声（也不留任何额外未跟踪文件）。
		expect(runGenerator(root).status).toBe(0);
		expect(goldenBytes(root)).toBe(committedGolden);
		expect(sh("git", ["status", "--porcelain", "--untracked-files=all"], root).stdout).toBe("");
	});

	it("工具顺序 == EXPECTED_ONEDEV_TOOLS，且条目 key 顺序稳定（反 sort/反重排）", () => {
		const root = makeFixture();
		expect(runGenerator(root).status).toBe(0);
		const snapshot = parseGoldenSnapshot(goldenBytes(root), "fixture/golden");
		// 名单取真相源（不硬编码 4 / 5）：新增工具应由这条直接跟上，而不是先改测试。
		const names = snapshot.tools.map((t: { name: string }) => t.name);
		expect(names).toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(Object.keys(snapshot.tools[0])).toEqual([
			"name",
			"label",
			"description",
			"promptSnippet",
			"parameters",
			"executeArity",
			"executeDigest",
			"exposure",
			"outputSchema",
		]);
	});
});

describe("轴②/③：脏树拒绝 + 负控（改坏 → 红 → 跑脚本 → 只回那一行）", () => {
	it("非 golden 的未提交改动 ⇒ exit 2，点名路径，且 golden 一个字节都没被写", () => {
		const root = makeFixture();
		writeFileSync(path.join(root, "src/index.ts"), "// half-finished\n", { flag: "a" });
		const before = goldenBytes(root);
		const r = runGenerator(root);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("GOLDEN: REFUSED[DIRTY_TREE]");
		expect(r.stderr).toContain("src/index.ts");
		expect(r.stderr.trimEnd().split("\n").at(-1)).toContain("GOLDEN: HAS RED");
		expect(goldenBytes(root)).toBe(before);
	});

	it("🔴 负控：改坏 executeDigest ⇒ 守卫只红一处；跑脚本 ⇒ 回绿且 numstat 恰好 1/1", () => {
		const root = makeFixture();
		const corruptedText = corruptFirstDigest(root);
		// 先让"坏基线"成为**已提交**状态：守卫必须靠内容判红，而不是靠工作区脏。
		expect(sh("git", [...GIT_ID, "commit", "-qam", "corrupt one digest"], root).status).toBe(0);

		// 1) 守卫侧：红，且**只**红在那一处（路径级断言，不是"diff 非空"）。
		const corrupted = parseGoldenSnapshot(corruptedText, "fixture/corrupted");
		const diff = diffToolSurfaceSnapshot(actual, corrupted);
		expect(diff).toHaveLength(1);
		expect(diff[0].startsWith("tools[0].executeDigest")).toBe(true);

		// 2) 脚本侧：唯一脏文件是 golden 自身 ⇒ 允许运行，且只把那一行改回去。
		const r = runGenerator(root);
		expect(r.status).toBe(0);
		expect(goldenBytes(root)).toBe(committedGolden);
		expect(sh("git", ["diff", "--numstat"], root).stdout.trim()).toBe(`1\t1\t${GOLDEN_REL}`);
		// 3) 回绿：与"实际注册面"逐字段全等。
		expect(
			diffToolSurfaceSnapshot(actual, parseGoldenSnapshot(goldenBytes(root), "fixture/repaired"))
		).toEqual([]);
	});
});

describe("轴⑤（pi-onedev#211）：map ⇄ golden 的 action 枚举交叉校验，写盘之前", () => {
	/**
	 * 改坏合成仓的**判决面**（`dist/tool-surface-map.js`，由 `src/tool-surface-map.ts` 编译而来）。
	 *
	 * 不需要（也不能）提交：`dist/` 在夹具的 `.gitignore` 里，脏树判据看不见它 —— 于是这次红
	 * **只能**来自 census 内容判据，正好是这条腿要证明的事。（若它靠"树脏"变红，那验的是 preflight。）
	 */
	function corruptCompiledMap(root: string, from: string, to: string): void {
		const p = path.join(root, "dist/tool-surface-map.js");
		const before = readFileSync(p, "utf8");
		const after = before.replace(from, to);
		expect(after, `夹具失效：dist/tool-surface-map.js 里没找到 ${from}`).not.toBe(before);
		writeFileSync(p, after);
	}

	/** 拒绝形态的统一断言：exit 1、点名两侧缺口、golden **零字节改动**、工作区无任何 diff。 */
	function expectRefusedWithGoldenUntouched(root: string, needle: string): void {
		const before = goldenBytes(root);
		const r = runGenerator(root);
		expect(r.status, `stderr=${r.stderr}`).toBe(1);
		expect(r.stderr).toContain("map 与 golden 的 action 枚举不一致");
		expect(r.stderr).toContain(needle);
		expect(r.stderr.trimEnd().split("\n").at(-1)).toContain("GOLDEN: FAILED");
		// fail-closed 且**零副作用**：一个字节都没落盘，git 侧看不到任何改动。
		expect(goldenBytes(root)).toBe(before);
		expect(goldenBytes(root)).toBe(committedGolden);
		expect(sh("git", ["diff", "--stat"], root).stdout).toBe("");
		expect(sh("git", ["status", "--porcelain"], root).stdout).toBe("");
	}

	it("槽改名：golden 侧未归位 + map 侧幽灵 ⇒ exit 1 且不写盘", () => {
		const root = makeFixture();
		corruptCompiledMap(root, '"onedev_issue.search": "issue",', '"onedev_issue.searchX": "issue",');
		expectRefusedWithGoldenUntouched(root, '"onedev_issue.search"');
	});

	it("槽搬到别的叶（集合不变、配额破）⇒ exit 1：覆盖对账看不出的搬运在这里出声", () => {
		const root = makeFixture();
		corruptCompiledMap(root, '"onedev_issue.get": "issue",', '"onedev_issue.get": "meta",');
		expectRefusedWithGoldenUntouched(root, "issue: 9 ≠ 10");
	});

	it("生成器全文恰好一处 writeFileSync（map 只读，不许出现第二个写盘点）", () => {
		const tsApi = createRequire(import.meta.url)("typescript") as typeof import("typescript");
		const source = readFileSync(SCRIPT, "utf8");
		const sf = tsApi.createSourceFile(
			"gen-tool-surface-golden.mjs",
			source,
			tsApi.ScriptTarget.ESNext,
			true,
			tsApi.ScriptKind.JS
		);
		const writes: number[] = [];
		const visit = (node: import("typescript").Node): void => {
			if (tsApi.isCallExpression(node)) {
				const callee = node.expression;
				if (tsApi.isIdentifier(callee) && callee.text === "writeFileSync") {
					writes.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
				}
			}
			tsApi.forEachChild(node, visit);
		};
		visit(sf);
		// 防空集恒真：一个写点都没有说明夹具/解析坏了，不是"合规"。
		expect(writes).toHaveLength(1);
	});
});

describe("轴④：生成器不得成为门禁腿（自动改基线比手工改更危险）", () => {
	it("package.json 里恰好一个入口引用它，且 gate 入口保持 `bash scripts/gate.sh`", () => {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
		};
		const entries = Object.entries(pkg.scripts).filter(([, cmd]) =>
			cmd.includes("gen-tool-surface-golden.mjs")
		);
		expect(entries).toEqual([["gen:golden", "node scripts/gen-tool-surface-golden.mjs"]]);
		expect(pkg.scripts.gate).toBe("bash scripts/gate.sh");
		// 任何"自动跑全部腿/全部检查"的入口也不许顺手带上生成器。
		for (const key of ["test", "check", "check:deep", "prepare"]) {
			expect(pkg.scripts[key], `${key} 不应调用生成器`).not.toContain("golden");
		}
	});

	it("gate.sh 的腿定义里没有任何一条指向生成器（全域扫描，不做位置哨兵）", () => {
		const gate = readFileSync(path.join(REPO_ROOT, "scripts/gate.sh"), "utf8");
		const legs = [...gate.matchAll(/^\s*"([a-z:-]+)\|([^"]+)"\s*$/gm)].map((m) => ({
			name: m[1],
			cmd: m[2],
		}));
		// 防空集恒真：腿没解析出来 ⇒ 判红，而不是"没有腿引用 ⇒ 合规"。
		expect(legs.length).toBeGreaterThanOrEqual(7);
		expect(legs.filter((l) => /gen:golden|gen-tool-surface|golden/.test(l.cmd))).toEqual([]);
		expect(legs.filter((l) => l.name.includes("golden"))).toEqual([]);
		// 整份 gate.sh（含前置自检段）也不许提到生成器：直接子串判据，命中即红并列出行号。
		const hits = gate
			.split("\n")
			.map((line, i) => ({ line, no: i + 1 }))
			.filter(
				(x) => /gen:golden|gen-tool-surface-golden/.test(x.line) && !x.line.trim().startsWith("#")
			);
		expect(hits).toEqual([]);
	});
});
