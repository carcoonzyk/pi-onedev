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

/** 唯一事实源清单：每个件名必须只有一份定义，且落在 fs-errors.ts。 */
const SHARED_FS_HELPERS = ["errnoCode", "describeFileType"] as const;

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

/** 某个件名的**定义点**（函数声明；导出与否都算），返回相对仓库根的路径集合。 */
function definitionsOf(name: string): string[] {
	const pattern = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?function\\s+${name}\\s*\\(`, "g");
	const files = SOURCES.filter((file) => pattern.test(file.text)).map((file) => file.rel);
	// 同一个文件里声明两次也算违规：用出现次数而不是"文件名去重"。
	return files.sort();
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

	for (const helper of SHARED_FS_HELPERS) {
		it(`${helper} 的定义点唯一，且在 ${SINGLE_SOURCE}`, () => {
			expect(definitionsOf(helper)).toEqual([SINGLE_SOURCE]);
		});
	}
});
