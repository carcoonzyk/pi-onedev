/**
 * 守卫：规矩面（pi-onedev#217 / 决策 `#207` resolution `#13564` 逐字定稿）。
 *
 * 被守护的三件事实（票面 DoD）：
 *
 *  1. **open 载荷字节 = 1080（±0）**：`src/protocol.ts` 的 `ONEDEV_PROTOCOL_SECTION` 是
 *     `guardPolicy: "block_once"` 时**唯一**会投递给模型的那段文本。改一个字都会改字节账，
 *     所以判据是**实测字节**，不是"看起来对"。
 *
 *     🔴 1080 的来历（pi-onedev#201 全景审查 B1 回修）：`#217` 按 13564 逐字落盘的定稿把
 *     `onedev_act(action:"claim")` 写进了 mustReadRules —— 而 `#214` 已让 `onedev_act` 硬切退场，
 *     那段文本等于教一条必败路径（照做 ⇒ 零 HTTP VALIDATION）。B1 把该处换成 `#213` 的新家
 *     `onedev_issue(action:"claim")`（+2 B：`act` 10 B → `issue` 12 B），**字节账重钉 1080**。
 *     定稿的字面内容因此有第二版事实源 —— 不是放松判据：字节仍是 ±0，只是基线随之搬家。
 *  2. **旧载荷零残留**：旧版《宪法》整包（1413 B）退出 open 载荷。判别串只对
 *     `src/protocol.ts` 生效 —— `references/protocols.md` 是**全文唯一源**，它当然还留着
 *     旧标题（那是搬家，不是复制）。
 *  3. **两条工具级纪律没有随整节删除而蒸发**：`完整 projectPath#number` / `406 按 hint 重试`
 *     必须出现在 `SKILL.md` 的 **「路由速查」段内**，且全文只出现一次（迁移 ≠ 复制）。
 *
 * 变异靶点（评审可复现）：
 *  - 把 `protocol.ts` 回退成旧整包 ⇒ 第 1/2 例判红（字节 1413 + 旧判别串在场）；
 *  - 把两条纪律从「路由速查」移回任意别处 ⇒ 第 3 例判红（段内搜不到）；
 *  - 把两条纪律同时留在旧位置（复制而非迁移）⇒ 第 3 例判红（全文出现 2 次）。
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ONEDEV_PROTOCOL_SECTION } from "../../src/protocol.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "pi-onedev", "SKILL.md");
const FULL_TEXT_PATH = path.join(REPO_ROOT, "skills", "pi-onedev", "references", "protocols.md");

/**
 * 定稿字节账（`#13564` 实测 1413 → 1078；pi-onedev#201 回修 B1 换掉 act 死引用后 1078 → 1080）。
 * 两个数字都是**实测**值，±0 是判据本身。
 */
const PROTOCOL_BYTES = 1080;

/** 旧 open 载荷的判别串：任意一条还在 ⇔ 旧整包没有完全退出载荷。 */
const OLD_PAYLOAD_MARKERS = [
	"宪法",
	"（硬约束，违反即失败）",
	"LivingMemory",
	"Reviewer & Guardrail Gate",
	"tests/guards/",
];

/** 一条工具级纪律的定稿全文（逐字，`#13564` §4）。 */
const PATH_DISCIPLINE = "- 工单引用一律写完整 `projectPath#number`（禁裸数字，防跨项目误改）。";
const STATUS_DISCIPLINE =
	"- 关闭/流转若返回 406，按报错 hint 里的候选状态名重试（实例可自定义状态名）。";

function read(rel: string): string {
	return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function nonEmptyLines(text: string): string[] {
	return text.split("\n").filter((line) => line.trim().length > 0);
}

/** markdown H2 章节体：`heading` 行 → 下一个 `## ` 之前；标题缺席 ⇒ 空串（判红）。 */
function section(body: string, heading: string): string {
	const start = body.indexOf(heading);
	if (start < 0) return "";
	const next = body.indexOf("\n## ", start + heading.length);
	return next < 0 ? body.slice(start) : body.slice(start, next);
}

/** 某成语在全文出现次数（判"迁移而非复制"）。 */
function occurrences(body: string, needle: string): number {
	return body.split(needle).length - 1;
}

describe("guard: 规矩面 — 铁律 open 载荷（#217 逐字定稿）", () => {
	it("字节实测 = 1080（±0）", () => {
		expect(Buffer.byteLength(ONEDEV_PROTOCOL_SECTION, "utf8")).toBe(PROTOCOL_BYTES);
	});

	it("结构 = 3 条铁律 + 1 行关单前指针，每条都带 @scope 标注", () => {
		const lines = nonEmptyLines(ONEDEV_PROTOCOL_SECTION);
		// 1 行标题 + 1 行 @scope:app + 4 条（每条 1 行标题 + 1 行正文）。
		expect(lines).toHaveLength(10);
		expect(lines[0]).toBe(
			"《OneDev 施工闭环铁律》（动手前必读；全文见 skills/pi-onedev/references/protocols.md）"
		);
		expect(lines[1]).toBe("@scope:app");

		const entries = lines.filter((line) => /^\d\.\s/.test(line));
		expect(entries).toHaveLength(4);
		for (const entry of entries) {
			expect(entry, `缺 @scope 标注：${entry}`).toMatch(/@scope:action:[a-z]+(?:,[a-z]+)*/);
		}
		expect(entries[0]).toBe("1. 工单即施工事实唯一锚点 @scope:action:create,update");
		expect(entries[1]).toBe("2. 子母工单拓扑 @scope:action:create,claim");
		expect(entries[2]).toBe("3. 地图守护 @scope:action:close");
		expect(entries[3]).toBe(
			"4. 关单前必读：独立 Reviewer 闭环 @scope:action:close（详见全文第 4 条）"
		);

		// 第 4 条是**指针**：紧跟的正文行必须点名 fresh reviewer 与 VERDICT: PASS。
		const pointerIdx = lines.indexOf(entries[3] ?? "");
		const pointerBody = lines[pointerIdx + 1] ?? "";
		expect(pointerBody).toContain("未出具 fresh reviewer 的 VERDICT: PASS 严禁关单");
		expect(pointerBody).toContain("本行只作指针");
	});

	it("指针指向唯一全文源（只搬家，不复制全文）", () => {
		expect(ONEDEV_PROTOCOL_SECTION).toContain("全文见 skills/pi-onedev/references/protocols.md");
		expect(ONEDEV_PROTOCOL_SECTION).toContain("正文见全文与 SKILL「规矩在哪」");
		expect(ONEDEV_PROTOCOL_SECTION).not.toContain("### 4. 独立 Reviewer 闭环");
	});

	it("旧载荷零残留（判别串逐条缺席）", () => {
		for (const marker of OLD_PAYLOAD_MARKERS) {
			expect(ONEDEV_PROTOCOL_SECTION.includes(marker), `旧 open 载荷残留判别串：${marker}`).toBe(
				false
			);
		}
		expect(ONEDEV_PROTOCOL_SECTION).not.toContain("四大绝对硬纪律");
	});
});

describe("guard: 规矩面 — SKILL.md 索引段（#217 定稿段）", () => {
	it("「四大绝对硬纪律」整节退出 SKILL，换成「规矩在哪」定稿段", () => {
		const body = read("skills/pi-onedev/SKILL.md");
		expect(body).not.toContain("## 四大绝对硬纪律");
		expect(body).not.toContain("跨项目 ID 混淆防呆");
		expect(body).not.toContain("状态流转 406 防呆");

		const where = section(body, "## 规矩在哪（单一事实源）");
		expect(where, "SKILL.md 缺「规矩在哪（单一事实源）」段").not.toBe("");
		expect(where).toContain("由抽屉打开 `onedev` App 时注入（`mustReadRules`）");
		expect(where).toContain("- **全文（唯一事实源）**：`references/protocols.md`。");
		expect(where).toContain("「独立 Reviewer 闭环与无守卫不关单」");
		expect(where).toContain("未出具 fresh `reviewer` 的 `VERDICT: PASS` 严禁关单");
		expect(where).toContain("以 `references/protocols.md` 为准并修另一处");
		// 四条定稿要点，一条都不能少。
		expect(where.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(4);
	});

	it("旧文本零残留：旧载荷标题与判别串在 SKILL 里逐条缺席", () => {
		const body = read("skills/pi-onedev/SKILL.md");
		for (const marker of ["《OneDev 施工闭环宪法》", ...OLD_PAYLOAD_MARKERS]) {
			expect(body.includes(marker), `SKILL.md 旧文本残留：${marker}`).toBe(false);
		}
	});

	it("两条工具级纪律落在「路由速查」段内（防蒸发，恰好一次）", () => {
		const body = read("skills/pi-onedev/SKILL.md");
		const routing = section(body, "## 路由速查");
		expect(routing, "SKILL.md 缺「路由速查」段").not.toBe("");
		expect(routing).toContain(PATH_DISCIPLINE);
		expect(routing).toContain(STATUS_DISCIPLINE);

		// 迁移 ≠ 复制：全文各恰好一次，且都在路由速查里。
		expect(occurrences(body, PATH_DISCIPLINE)).toBe(1);
		expect(occurrences(body, STATUS_DISCIPLINE)).toBe(1);

		// 「规矩在哪」排在「路由速查」之后（索引段在速查表之后，不抢表头）。
		const routingAt = body.indexOf("## 路由速查");
		const whereAt = body.indexOf("## 规矩在哪（单一事实源）");
		expect(whereAt).toBeGreaterThan(routingAt);
	});
});

describe("guard: 规矩面 — 全文唯一源不被复制进 SKILL/protocol", () => {
	it("references/protocols.md 保留完整四条（本票不动它，指针不得替代全文）", () => {
		const full = readFileSync(FULL_TEXT_PATH, "utf8");
		expect(full).toContain("## 四大绝对硬纪律（违反即失败）");
		expect(full).toContain("### 4. 独立 Reviewer 闭环与无守卫不关单");
		// 指针点名的章节标题必须在全文里真实存在（不是悬空引用）。
		expect(ONEDEV_PROTOCOL_SECTION).toContain("独立 Reviewer 闭环");
		expect(read("skills/pi-onedev/SKILL.md")).toContain("「独立 Reviewer 闭环与无守卫不关单」");
	});
});
