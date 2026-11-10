/**
 * daemon 本地 FS 判据的**单一事实源**守卫（pi-onedev#173 轮 2 / P2-3）。
 *
 * 病史（轮 1 review P3）：`errnoCode` 在 fs-errors.ts:11 与 probe.ts:42 各有一份，
 * `describeType` 在 paths.ts:72 与 socket-file.ts:24 各有一份——而 worker 的自述是
 * 「判据只有一份」。删掉任一副本**不会红任何行为用例**：同一份判据两个副本，行为当然一致。
 *
 * 所以这条守卫判的是**结构事实**，不是行为：
 *   ① 扫描域 = 整棵 src 树下的所有 .ts（不硬编码单路径，也不只看 src/daemon）；
 *   ② 件名 → **定义点集合**必须恰好是 `["src/daemon/fs-errors.ts"]`；
 *   ③ 域大小与域外反证：扫描必须看到 >100 个源文件且包含非 daemon 文件（证明域不是窄的），
 *      且一个不存在的 helper 名必须解析成空集（证明扫描器不是"恒真匹配"）。
 *
 * 判据形态是「函数**声明**」而不是「文本出现」：`import { errnoCode } from "./fs-errors.js"`
 * 与 `errnoCode(err)` 的调用都不算定义点——否则守卫会因为正常引用而误红。
 */
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "..", "..", "src");
const SINGLE_SOURCE = "src/daemon/fs-errors.ts";

/**
 * 唯一事实源清单：每个件名必须只有一份定义，且落在 fs-errors.ts。
 *
 * 清单本身不许腐化（轮 2 / W-1）：见下方「每个导出函数都已登记」的反射断言——新增一个
 * 共用小件却忘了登记，守卫会红，而不是安静地少守一条轴。
 */
const SHARED_FS_HELPERS = [
	"currentUid",
	"describeFileType",
	"errnoCode",
	"errorMessage",
	"insecureError",
] as const;

/** 枚举扫描域：src 下所有 .ts（递归；不依赖 git、不依赖单目录）。 */
function scanSources(): Array<{ rel: string; text: string }> {
	const entries = readdirSync(SRC, { recursive: true, withFileTypes: true });
	const out: Array<{ rel: string; text: string }> = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
		const abs = path.join(entry.parentPath, entry.name);
		out.push({
			rel: path.relative(path.resolve(SRC, ".."), abs).split(path.sep).join("/"),
			text: readFileSync(abs, "utf8"),
		});
	}
	return out;
}

const SOURCES = scanSources();

/**
 * 某个件名的**定义点**（函数声明；导出与否都算），按**出现次数**展开（同文件两次声明 ⇒ 该
 * 路径出现两次），返回相对仓库根的路径列表。
 *
 * 🔴 病史（轮 2 / P1-3）：这里原本是 `const pattern = new RegExp(..., "g")` 只建一次，
 * 然后 `SOURCES.filter((f) => pattern.test(f.text))`——`test()` 会推进 `lastIndex`，于是
 * **跨文件残留**：命中位置早于上次 lastIndex 的文件被静默跳过。实测在 src/daemon/lease.ts
 * 顶部插入一份重复的 `function errnoCode` 后，守卫 4/4 全绿（tsc 也不报：不同模块同名函数
 * 合法）⇒ 这条轴当时没有任何防退化力。另：注释声称"同文件两次声明也违规"，实现却按文件名
 * 去重，判据没落地。
 *
 * 现在的形态：**每个文件新建一次正则**（不共享 lastIndex）+ `matchAll` 计数 + 重复展开。
 * 两条负控在下面各有一条用例（跨文件漏检、同文件重复声明）。
 */
function definitionsOf(
	name: string,
	sources: Array<{ rel: string; text: string }> = SOURCES
): string[] {
	const out: string[] = [];
	for (const file of sources) {
		const pattern = new RegExp(`(?:^|\\n)[ \\t]*(?:export\\s+)?function\\s+${name}\\s*\\(`, "g");
		for (const _hit of file.text.matchAll(pattern)) out.push(file.rel);
	}
	return out.sort();
}

describe("daemon 本地 FS 判据：每件只有一份定义（#173 轮 2 / P2-3）", () => {
	it("扫描域覆盖整棵 src（不是单文件哨兵）", () => {
		// 地板（只允许增长）：2026-11-10 实测 97 个 .ts。窄到一个目录时这条立刻红。
		expect(SOURCES.length).toBeGreaterThanOrEqual(90);
		const rels = SOURCES.map((f) => f.rel);
		expect(rels).toContain(SINGLE_SOURCE);
		// 域外同形反证：非 daemon 的源文件也在域内（否则"只有一份"可能只是"只扫了一个目录"）。
		expect(rels).toContain("src/client.ts");
		expect(rels).toContain("src/tools/issue.ts");
	});

	it("扫描器不会恒真：不存在的件名解析为空集", () => {
		expect(definitionsOf("noSuchHelperInThisRepo")).toEqual([]);
	});

	it("扫描器不得因 lastIndex 残留而漏掉后续文件（轮 2 / P1-3 回归）", () => {
		// 第一个文件里的定义**远在**后面（3600 字节后），第二个文件里的定义在**偏移 0**：
		// 共享 lastIndex 的实现会把第二个文件整份跳过（旧实现实测漏检）。
		const late = `${"# filler\n".repeat(400)}function errnoCode(err: unknown) {\n\treturn "";\n}`;
		const early = 'function errnoCode(err: unknown) {\n\treturn "";\n}';
		expect(
			definitionsOf("errnoCode", [
				{ rel: "src/zz-late.ts", text: late },
				{ rel: "src/aa-early.ts", text: early },
			])
		).toEqual(["src/aa-early.ts", "src/zz-late.ts"]);
	});

	it("同一个文件里声明两次 ⇒ 记两个定义点（不是按文件名去重）", () => {
		const twice =
			'function errnoCode(err: unknown) {\n\treturn "";\n}\nfunction errnoCode(err: unknown) {\n\treturn "";\n}';
		expect(definitionsOf("errnoCode", [{ rel: "src/dup.ts", text: twice }])).toEqual([
			"src/dup.ts",
			"src/dup.ts",
		]);
	});

	it("fs-errors.ts 的每个导出函数都已登记在清单里（清单不得腐化）", () => {
		const source = SOURCES.find((file) => file.rel === SINGLE_SOURCE);
		expect(source).toBeDefined();
		const exported = [...(source?.text ?? "").matchAll(/export function (\w+)\s*\(/g)].map(
			(match) => match[1]
		);
		// 地板：域为空时"完全相等"会变成恒真（0 个导出 == 空清单）。
		expect(exported.length).toBeGreaterThanOrEqual(2);
		expect([...exported].sort()).toEqual([...SHARED_FS_HELPERS].sort());
	});

	for (const helper of SHARED_FS_HELPERS) {
		it(`${helper} 的定义点唯一，且在 ${SINGLE_SOURCE}`, () => {
			expect(definitionsOf(helper)).toEqual([SINGLE_SOURCE]);
		});
	}
});
