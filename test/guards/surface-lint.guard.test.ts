/**
 * 守卫：`lint:surface` 尺子腿（pi-onedev#212）。
 *
 * 判据来源：`#203` resolution 13549（只判仓内自面、机器守键集/人守语义）、
 * `#209` resolution 13561（action 枚举派生自 golden；举证 = 生成模板 + 键集守卫）、
 * `infra#58` 三谓词（同运行上下文 / 同失败语义 / 词面闭合）。
 *
 * ## 三类变异各自红（票面 DoD 原文，逐条在这里有常驻断言）
 *   删槽（map 变）             ⇒ P1 `censusVerdict` 红（**真 census 路径**：改 map 对象本身，
 *                                不自己拼一个假 census 数组喂断言）；
 *   删举证行                   ⇒ P2 `evidenceVerdict` 红（点名 `缺少举证行 <slot>`）；
 *   破词面闭包（悬空词/去 id 词/叶名漂移/词面互吞）⇒ P3 `lexiconVerdict` 红。
 *
 * ## 机器守什么、不守什么
 * 机器只查「填了没有 / 键集齐不齐 / 词有没有锚点」；**语义列填错不判红**（`#203` §2 交给
 * reviewer）—— 这条本身也有一条常驻用例钉住，否则"机器装懂"随时会以善意之名加进来。
 *
 * ## 判据纪律
 * 不用文本 grep 冒充判据：CLI 走真进程（`spawnSync` 真 node + 真脚本），写盘点用 TypeScript
 * AST 计数，`--write` 的幂等/脏树拒绝在**真 git 夹具**里跑（`gitDirtyPaths` 是 fail-closed 的，
 * 拿假目录测不出它的行为）。
 */
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { locateDrawer } from "../../scripts/lib/drawer-judge.mjs";
import {
	EVIDENCE_REL,
	GOLDEN_REL,
	REPO_ROOT,
	SEMANTIC_COLUMNS,
	censusVerdict,
	evidenceTemplate,
	evidenceVerdict,
	lexiconVerdict,
	readDerivedSlots,
	readDrawerSurface,
	readEvidence,
	renderEvidence,
	runLint,
	splitSlot,
} from "../../scripts/lint-surface.mjs";
import { LEAF_TOOL_NAMES, SLOT_TO_LEAF } from "../../src/tool-surface-map.js";

/** P4（#220）的判据源：抽屉检出。真仓解析一次即可（夹具里用 --drawer 显式传入）。 */
const DRAWER_ROOT = locateDrawer(REPO_ROOT, undefined);

const SCRIPT = path.join(REPO_ROOT, "scripts/lint-surface.mjs");
const EVIDENCE_ABS = path.join(REPO_ROOT, EVIDENCE_REL);
const GOLDEN_ABS = path.join(REPO_ROOT, GOLDEN_REL);

/** 真事实（golden 派生槽 + 检查表 + App 声明面），一次读齐。 */
const slots: string[] = readDerivedSlots(REPO_ROOT);
const rows: Array<Record<string, unknown>> = readEvidence(REPO_ROOT).rows;
const drawer = readDrawerSurface(REPO_ROOT);
const mutableSlots = SLOT_TO_LEAF as unknown as Record<string, string>;
const leafOf = (slot: string): string | undefined => mutableSlots[slot];

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function runScript(args: string[], cwd = REPO_ROOT) {
	const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function git(args: string[], cwd: string) {
	const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr}`);
	return r.stdout;
}

/**
 * 合成域：复制**真** golden / 检查表 / App 声明面（不重造事实），可选删除或覆盖某些路径，
 * 再 `git init` + 一次提交（`--write` 的脏树判据要求真 git 仓）。
 */
function fixture(options: { drop?: string[]; keepEvidence?: boolean } = {}): string {
	const root = mkdtempSync(path.join(tmpdir(), "pi-onedev-surface-"));
	fixtures.push(root);
	const copies = [GOLDEN_REL, "src/app-drawer.ts"];
	const drop = new Set(options.drop ?? []);
	if (options.keepEvidence !== false && ![...drop].includes(EVIDENCE_REL))
		copies.push(EVIDENCE_REL);
	for (const rel of copies) {
		const dest = path.join(root, rel);
		mkdirSync(path.dirname(dest), { recursive: true });
		cpSync(path.join(REPO_ROOT, rel), dest);
	}
	// P4（pi-onedev#220）判的是**注册面生产字节**（dist/index.js）⇒ 夹具也得有它：否则
	// 「判据缺输入」会以 exit 2 抢在 P1-P3 判红之前（那正是本文件末尾要钉的 fail-closed 面）。
	cpSync(path.join(REPO_ROOT, "dist"), path.join(root, "dist"), { recursive: true });
	// dist/ 的运行时依赖（typebox 等）须可解析：夹具不重装 node_modules，直接链到真仓那份.
	symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "dir");
	git(["init", "-q"], root);
	git(["add", "-A"], root);
	git(["commit", "-qm", "fixture"], root);
	return root;
}

/** 把检查表按行过滤后再落盘（模拟"人删掉一行举证"这种最自然的破坏形态）。 */
function writeRows(root: string, next: Array<Record<string, unknown>>) {
	const doc = {
		...JSON.parse(readFileSync(path.join(REPO_ROOT, EVIDENCE_REL), "utf8")),
		rows: next,
	};
	writeFileSync(path.join(root, EVIDENCE_REL), `${JSON.stringify(doc, null, "\t")}\n`);
}

describe("真实仓：三谓词恒绿（既不是恒红，也不是空跑）", () => {
	it("P1/P2/P3 全绿，且槽数 / 举证行数都是 24（空集恒真会在这一步现形）", () => {
		const verdict = runLint();
		expect(verdict.ok, JSON.stringify(verdict.groups.map((g) => g.problems))).toBe(true);
		expect(verdict.groups.map((g) => g.id)).toEqual(["P1", "P2", "P3"]);
		expect(verdict.counts).toEqual({ slots: 24, rows: 24 });
		expect(verdict.groups.every((g) => g.problems.length === 0)).toBe(true);
	});

	it("真 CLI：横幅 + 三谓词逐条 + 挂账行 + 汇总行 `SURFACE: GREEN`，exit 0", () => {
		const r = runScript([]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("════════ lint:surface · pi-onedev#212");
		expect(r.out).toContain("✓ P1 枚举交叉校验");
		expect(r.out).toContain("✓ P2 举证键集");
		expect(r.out).toContain("✓ P3 词面闭合");
		expect(r.out).toContain("挂账 2");
		expect(r.out).toContain("SURFACE: GREEN");
	});

	it("判据模式只读：跑完 golden 与检查表逐字节零改动（门禁腿绝不改基线）", () => {
		const before = [EVIDENCE_ABS, GOLDEN_ABS].map((f) => readFileSync(f, "utf8"));
		runScript([]);
		const after = [EVIDENCE_ABS, GOLDEN_ABS].map((f) => readFileSync(f, "utf8"));
		expect(after).toEqual(before);
	});
});

describe("P1 删槽 ⇒ 交叉校验红（走真 census，不拼假数组）", () => {
	it("🔴 删槽（map 少一条槽）⇒ 判红并点名该槽 + 分叶配额出声", () => {
		const key = "onedev_plan.audit";
		const saved = mutableSlots[key];
		try {
			delete mutableSlots[key];
			const { problems } = censusVerdict(slots);
			expect(problems).toContain(`未归位槽 ${key}（golden 有、map 没有）`);
			expect(problems.some((p) => p.startsWith("分叶配额不符 plan:"))).toBe(true);
		} finally {
			mutableSlots[key] = saved;
		}
		// 还原后必须回绿（原子还原，不留半破坏状态）。
		expect(censusVerdict(slots).problems).toEqual([]);
	});

	it("🔴 map 多一条幽灵槽 ⇒ `幽灵槽` 方向也出声（双向对账）", () => {
		const key = "onedev_plan.ghostSlot";
		try {
			mutableSlots[key] = "meta";
			const { problems } = censusVerdict(slots);
			expect(problems.some((p) => p.includes("幽灵槽 onedev_plan.ghostSlot"))).toBe(true);
		} finally {
			delete mutableSlots[key];
		}
		expect(censusVerdict(slots).problems).toEqual([]);
	});
});

describe("P2 键集守卫（不多不少不重、每格非空；语义对错不判）", () => {
	const base = () => structuredClone(rows);

	it("🔴 删一行举证 ⇒ 点名 `缺少举证行 <slot>`", () => {
		const next = base().filter((r) => r.slot !== "onedev_plan.worklog");
		const problems = evidenceVerdict({ slots, rows: next, leafOf });
		expect(problems).toContain("缺少举证行 onedev_plan.worklog（键集守卫：删一行即红）");
	});

	it("🔴 幽灵行 / 重复行 ⇒ 各自点名（多一行与写两遍都不是合规）", () => {
		const ghost = [...base(), { ...base()[0], slot: "onedev_plan.phantom" }];
		expect(
			evidenceVerdict({ slots, rows: ghost, leafOf }).some((p) =>
				p.includes("幽灵举证行 onedev_plan.phantom")
			)
		).toBe(true);
		const duped = [...base(), base()[0]];
		expect(
			evidenceVerdict({ slots, rows: duped, leafOf }).some((p) => p.includes("重复举证行"))
		).toBe(true);
	});

	it("🔴 机器列漂移（叶不一致 / tool 列 / action 列）⇒ 红", () => {
		const wrongLeaf = base();
		wrongLeaf[0] = { ...wrongLeaf[0], leaf: "meta" };
		expect(
			evidenceVerdict({ slots, rows: wrongLeaf, leafOf }).some((p) => p.includes("叶不一致"))
		).toBe(true);
		const wrongTool = base();
		wrongTool[0] = { ...wrongTool[0], tool: "onedev_plan" };
		expect(
			evidenceVerdict({ slots, rows: wrongTool, leafOf }).some((p) => p.includes("tool 列漂移"))
		).toBe(true);
		const wrongAction = base();
		wrongAction[0] = { ...wrongAction[0], action: "list" };
		expect(
			evidenceVerdict({ slots, rows: wrongAction, leafOf }).some((p) => p.includes("action 列漂移"))
		).toBe(true);
	});

	it("🔴 任一语义格为空 / 纯空白 ⇒ 红（每格非空是键集守卫的一部分）", () => {
		for (const col of SEMANTIC_COLUMNS) {
			const next = base();
			next[3] = { ...next[3], [col]: "   " };
			const problems = evidenceVerdict({ slots, rows: next, leafOf });
			expect(
				problems.some((p) => p.includes(`语义格 ${col} 为空`)),
				`列 ${col} 的空格没有被判红`
			).toBe(true);
		}
	});

	it("语义列填错但非空 ⇒ **不**判红（机器不装懂，留 reviewer — #203 §2）", () => {
		const next = base();
		for (const row of next) {
			for (const col of SEMANTIC_COLUMNS) row[col] = "填得再离谱也算填了：结论归 reviewer";
		}
		expect(evidenceVerdict({ slots, rows: next, leafOf })).toEqual([]);
	});
});

describe("P3 词面谓词（⊇ 自己 / ⊅ 别人 的仓内可判面）", () => {
	const realInput = () => ({
		appId: drawer.appId,
		keywords: [...drawer.keywords],
		anchors: [...drawer.anchors],
		leafNames: Object.keys(LEAF_TOOL_NAMES),
		leafToolNames: { ...LEAF_TOOL_NAMES },
		actionTerms: slots.map((s) => splitSlot(s)[1]).filter((a) => a !== null),
	});

	it("真实仓：每个 keyword 都有仓内锚点、id 词在词面内、8 叶名 = onedev_<叶>", () => {
		expect(drawer.appId).toBe("onedev");
		expect(drawer.keywords.length).toBeGreaterThan(0);
		expect(lexiconVerdict(realInput())).toEqual([]);
	});

	it("🔴 破词面闭包（加悬空词）⇒ 红并点名该词", () => {
		const input = realInput();
		input.keywords.push("gitea");
		expect(lexiconVerdict(input)).toContain(
			"悬空词面「gitea」：仓内自面里没有锚点（App 声明 / 叶名 / 叶工具名 / action 枚举）"
		);
	});

	it("🔴 ⊇自己 破损（去掉自己的 id 词）⇒ 红", () => {
		const input = realInput();
		input.keywords = input.keywords.filter((k: string) => k !== "onedev");
		expect(lexiconVerdict(input).some((p) => p.includes("缺自己的 id 词「onedev」"))).toBe(true);
	});

	it("🔴 叶名漂移（frontier 留 alias `onedev_ready`）⇒ 红（#204 §4 硬切不留 alias）", () => {
		const input = realInput();
		input.leafToolNames.frontier = "onedev_ready";
		expect(
			lexiconVerdict(input).some((p) => p.includes("与叶名不闭合（须 = onedev_frontier）"))
		).toBe(true);
	});

	it("🔴 叶子词面互相吞并（前缀撞车）⇒ 红", () => {
		const input = realInput();
		input.leafNames = ["pull", "pull_request"];
		input.leafToolNames = { pull: "onedev_pull", pull_request: "onedev_pull_request" };
		expect(lexiconVerdict(input).some((p) => p.includes("互相吞并"))).toBe(true);
	});

	it("🔴 重复 keyword ⇒ 红（同一入口词只许一次）", () => {
		const input = realInput();
		input.keywords.push("onedev");
		expect(lexiconVerdict(input).some((p) => p.includes("重复词"))).toBe(true);
	});
});

describe("检查表 golden：生成器唯一写入口 + 幂等 + 不进 gate", () => {
	it("模板键集由 map 生成：与派生槽逐位相等，机器列来自 map，旧语义列按槽保留", () => {
		const filled = rows.map((r) => ({ ...r, sameRunContext: `旧值 ${r.slot}` }));
		const doc = evidenceTemplate({ slots, leafOf, previousRows: filled });
		expect(doc.rows.map((r) => r.slot)).toEqual(slots);
		for (const row of doc.rows) {
			expect(row.leaf).toBe(leafOf(row.slot));
			expect(row.tool).toBe(splitSlot(row.slot)[0]);
			expect(row.action).toBe(splitSlot(row.slot)[1]);
			expect(row.sameRunContext).toBe(`旧值 ${row.slot}`);
		}
		// 新槽（旧表里没有）⇒ 语义列留空等人填，绝不代填。
		const shrunk = evidenceTemplate({ slots, leafOf, previousRows: filled.slice(0, 3) });
		expect(shrunk.rows.filter((r) => r.sameRunContext === "").length).toBe(slots.length - 3);
		expect(renderEvidence(shrunk)).toContain('"slot"');
	});

	it("真 CLI --write：干净树首次 WROTE、二次 UNCHANGED（幂等；且绝不改机器列）", () => {
		const root = fixture({ keepEvidence: false });
		const first = runScript(["--write", "--root", root]);
		expect(first.status, first.out).toBe(0);
		expect(first.out).toContain("EVIDENCE: WROTE");
		const generated = JSON.parse(readFileSync(path.join(root, EVIDENCE_REL), "utf8")) as {
			rows: Array<Record<string, unknown>>;
		};
		expect(generated.rows.map((r) => r.slot)).toEqual(slots);
		const second = runScript(["--write", "--root", root]);
		expect(second.status, second.out).toBe(0);
		expect(second.out).toContain("EVIDENCE: UNCHANGED");
	});

	it("🔴 脏树（检查表以外有未提交改动）⇒ exit 2 拒跑，点名脏路径且不写盘", () => {
		const root = fixture();
		writeFileSync(path.join(root, "dirty.txt"), "x\n");
		const before = readFileSync(path.join(root, EVIDENCE_REL), "utf8");
		const r = runScript(["--write", "--root", root]);
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SURFACE: INPUT RED");
		expect(r.out).toContain("dirty.txt");
		expect(r.out).toContain("先提交源码");
		expect(readFileSync(path.join(root, EVIDENCE_REL), "utf8")).toBe(before);
	});

	it("gate 不自动重锚：`lint:surface` 脚本无 --write，gate.sh 腿里不出现 --write / gen:evidence", () => {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts["lint:surface"]).toBe("node scripts/lint-surface.mjs");
		expect(pkg.scripts["gen:evidence"]).toBe("node scripts/lint-surface.mjs --write");
		expect(pkg.scripts.gate).toBe("bash scripts/gate.sh");
		const gate = readFileSync(path.join(REPO_ROOT, "scripts/gate.sh"), "utf8");
		const legs = [...gate.matchAll(/^\s*"([a-z:-]+)\|([^"]+)"\s*$/gm)].map((m) => ({
			name: m[1],
			cmd: m[2],
		}));
		// 防空集恒真：腿没解析出来 ⇒ 判红（不是"没有腿调用生成器 ⇒ 合规"）。
		expect(legs.length).toBeGreaterThanOrEqual(8);
		expect(legs.filter((l) => /--write|gen:evidence/.test(l.cmd ?? ""))).toEqual([]);
		expect(legs.map((l) => l.name)).toContain("lint:surface");
		expect(legs.find((l) => l.name === "lint:surface")?.cmd).toBe("npm run lint:surface");
	});

	it("写盘点恰好一处 writeFileSync（AST 计数：多一个写点 = 出现第二条写入口）", () => {
		const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
		const source = readFileSync(SCRIPT, "utf8");
		const sf = ts.createSourceFile(
			"lint-surface.mjs",
			source,
			ts.ScriptTarget.ESNext,
			true,
			ts.ScriptKind.JS
		);
		const writes: number[] = [];
		const visit = (node: import("typescript").Node): void => {
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				if (ts.isIdentifier(callee) && callee.text === "writeFileSync") {
					writes.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
		expect(writes).toHaveLength(1);
	});
});

describe("缺表 / 坏表 ⇒ fail-closed（防空集恒真）", () => {
	it("🔴 夹具里删掉检查表 ⇒ exit 2 + `SURFACE: INPUT RED`（不静默当空表）", () => {
		const root = fixture({ drop: [EVIDENCE_REL] });
		const r = runScript(["--root", root]);
		expect(r.status, r.out).toBe(2);
		expect(r.out).toContain("SURFACE: INPUT RED");
		expect(r.out).toContain(EVIDENCE_REL);
	});

	it("🔴 夹具里真删一行 ⇒ exit 1 且点名该槽（真 CLI 红，不是只在纯函数里红）", () => {
		const root = fixture();
		writeRows(
			root,
			rows.filter((r) => r.slot !== "onedev_meta.schema")
		);
		const r = runScript(["--root", root, "--drawer", DRAWER_ROOT ?? ""]);
		expect(r.status, r.out).toBe(1);
		expect(r.out).toContain("SURFACE: HAS RED");
		expect(r.out).toContain("缺少举证行 onedev_meta.schema");
	});
});
