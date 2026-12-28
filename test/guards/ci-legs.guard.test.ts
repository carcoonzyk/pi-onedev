/**
 * 守卫：`.github/workflows/ci.yml` 必须覆盖 `scripts/gate.sh` 的全部 8 条门禁腿。
 *
 * 单一事实源 = `scripts/gate.sh` 的 `LEGS` 数组；这里不手写第二份腿清单。CI job 步骤里必须
 * 逐腿出现 `- run: npm run <leg>`（按整行精确匹配，防 `check` 被 `check:file-size` 冒充）；
 * 聚合 job `gate` 必须 `if: always()` 且 `needs` 覆盖除自身外的全部 job（否则某条腿在 GitHub
 * 上悄悄漏跑、或者某 job 失败不汇入聚合判词）。
 *
 * 变异靶点（评审可复现）：
 *   - 从 ci.yml 删掉 `- run: npm run test` ⇒ 红并点名 `test`；
 *   - 从 `gate.needs` 删掉 `deep` ⇒ 红并点名 `deep`（未汇入聚合判词）；
 *   - 删掉 `if: always()` ⇒ 红（失败会短路聚合 job，gate 变成 skipped 而非 fail）。
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GATE_SH = readFileSync(path.join(REPO_ROOT, "scripts/gate.sh"), "utf8");
const CI_YML = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");

/** 从 gate.sh 的 LEGS 数组解析腿名（唯一来源）。 */
function legsFromGateSh(text: string): string[] {
	const block = text.match(/^LEGS=\(([\s\S]*?)^\)/m);
	if (!block) return [];
	const legs: string[] = [];
	for (const line of block[1].split("\n")) {
		const m = line.match(/^\s*"([^|"]+)\|[^"]*"\s*$/);
		if (m) legs.push(m[1]);
	}
	return legs;
}

/** ci.yml 的步骤行里精确出现的 `npm run <leg>` 集合。 */
function runLines(ciText: string): string[] {
	return ciText
		.split("\n")
		.map((line) => line.trim())
		.map((line) => line.match(/^- run: npm (?:run )?(\S+)$/)?.[1])
		.filter((leg): leg is string => leg !== undefined);
}

/** 缺少覆盖的腿（点名，不返回布尔）。 */
function missingLegs(ciText: string, legs: readonly string[]): string[] {
	const covered = new Set(runLines(ciText));
	return legs.filter((leg) => !covered.has(leg));
}

/** jobs 块里的 job id（2 空格缩进的键）。 */
function jobIds(ciText: string): string[] {
	const start = ciText.split("\n").findIndex((line) => line.trim() === "jobs:");
	if (start === -1) return [];
	const ids: string[] = [];
	for (const line of ciText.split("\n").slice(start + 1)) {
		if (line.length > 0 && !line.startsWith(" ")) break;
		const m = line.match(/^ {2}([a-z][a-z0-9-]*):\s*$/);
		if (m) ids.push(m[1]);
	}
	return ids;
}

/** `gate` job 的 needs 列表。 */
function gateNeeds(ciText: string): string[] {
	const lines = ciText.split("\n");
	const start = lines.findIndex((line) => /^ {2}gate:\s*$/.test(line));
	if (start === -1) return [];
	for (let i = start + 1; i < lines.length; i += 1) {
		if (lines[i].length > 0 && !lines[i].startsWith(" ")) break;
		const m = lines[i].match(/^ {4}needs:\s*\[([^\]]*)\]\s*$/);
		if (m) {
			return m[1]
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		}
	}
	return [];
}

describe("CI 工作流覆盖 gate.sh 全部腿（多 lane GitHub Actions 门禁）", () => {
	const legs = legsFromGateSh(GATE_SH);

	it("从 gate.sh 解析出的腿非空（防空集恒真）", () => {
		expect(legs).toHaveLength(8);
		expect(legs).toContain("build");
		expect(legs).toContain("test");
		expect(legs).toContain("check:version-matrix");
	});

	it("ci.yml 对 8 条腿逐腿有 `- run: npm run <leg>` 步骤", () => {
		expect(missingLegs(CI_YML, legs)).toEqual([]);
	});

	it("聚合 job `gate` 的 needs 覆盖除自身外的全部 job，并且 if: always()", () => {
		const ids = jobIds(CI_YML);
		const expected = ids.filter((id) => id !== "gate").sort();
		expect(expected.length).toBeGreaterThanOrEqual(5);
		expect([...gateNeeds(CI_YML)].sort()).toEqual(expected);
		expect(CI_YML).toMatch(/^ {2}gate:\s*\n(?:.*\n)*? {4}if: always\(\)$/m);
	});
});

describe("Teeth Control：变异各自独立红", () => {
	it("删掉 `- run: npm run test` ⇒ 只点名 test", () => {
		const mutated = CI_YML.replace(/^.*- run: npm (?:run )?test\s*$/m, "");
		expect(missingLegs(mutated, legsFromGateSh(GATE_SH))).toEqual(["test"]);
	});

	it("删掉 `gate.needs` 的 deep ⇒ 点名缺 deep", () => {
		const mutated = CI_YML.replace(
			"needs: [build, check, surface, test, deep]",
			"needs: [build, check, surface, test]"
		);
		const ids = jobIds(CI_YML).filter((id) => id !== "gate");
		const missing = ids.filter((id) => !gateNeeds(mutated).includes(id));
		expect(missing).toEqual(["deep"]);
	});

	it("删掉 `if: always()` ⇒ 该行断言红", () => {
		const mutated = CI_YML.replace(/^ {4}if: always\(\)\n/m, "");
		expect(mutated).not.toMatch(/^ {2}gate:\s*\n(?:.*\n)*? {4}if: always\(\)$/m);
	});
});
