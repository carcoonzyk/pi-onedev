/**
 * 报告对象与两个渲染层（pi-onedev#176；决议 #170 §3/§4）。
 *
 * 三条判据，全部是**行为**判据：
 *  1. **同源**：先有一份结构化报告对象，文本与 JSON 只是它的两种渲染；逐项 status 集合必须相等；
 *  2. **互不影响**：深冻结报告对象后两个渲染器仍然工作，且报告对象不被渲染器改写（反之亦然：
 *     改一项 status，两边必须**同时**变——渲染器不得自己算一遍）；
 *  3. **单点脱敏**：buildReport 是唯一的报告成形点，凭证只可能在这里被抹掉。
 *
 * 病史：doctor 这类"人读文本 + 机器 JSON"最容易退化成两条各自计算的路径（文本一份、
 * JSON 一份），于是 JSON 里的 FAIL 与文本里的 PASS 长期共存而无人发现。
 */
import { describe, expect, it } from "vitest";
import { renderJson } from "../src/doctor/render-json.js";
import { renderText } from "../src/doctor/render-text.js";
import { buildReport } from "../src/doctor/report.js";
import type { DoctorItem, DoctorReport, ItemStatus, RawReport } from "../src/doctor/types.js";

const TOKEN = "canary-token-w6-report";

function rawReport(statuses: Array<[string, ItemStatus, string]>): RawReport {
	return {
		generatedAt: "2026-11-11T00:00:00.000Z",
		account: "work",
		server: "https://www.onedev.test",
		configPath: "/mnt/tmp/pi-onedev-w6-evidence/config.json",
		daemonStartedByDoctor: false,
		items: statuses.map(([id, status, detail]) => ({
			id,
			status,
			detail,
			hint: status === "PASS" ? "" : `修 ${id}`,
		})),
		notes: ["口径提醒：protocolViolations 在窗口溢出后可能含合法晚到帧"],
	};
}

const FULL = [
	["extension.surface", "PASS", "pi-onedev 0.1.0"],
	["extension.tools", "PASS", "4/4"],
	["config.file", "PASS", "0600"],
	["config.parse", "PASS", "1 账号"],
	["daemon.dir", "PASS", "0700"],
	["daemon.socket", "PASS", "0600"],
	["daemon.hello", "PASS", "major 1"],
	["account.identity", "PASS", "work"],
	["account.session", "PASS", "generation 1"],
	["account.credential", "PASS", "token"],
	["runtime.capacity", "PASS", "active 0"],
	["runtime.me", "PASS", "single-flight 1"],
	["runtime.recent-error", "PASS", "无"],
	["protocol.violations", "PASS", "0"],
	["protocol.evicted-late", "PASS", "0"],
	["protocol.evicted-overflowed", "PASS", "否"],
	["upstream.me", "PASS", "HTTP 200"],
] as const satisfies ReadonlyArray<readonly [string, ItemStatus, string]>;

function report(): DoctorReport {
	return buildReport(rawReport([...FULL]), []);
}

/** 文本里每一项的 `id → status`（渲染格式是契约：两空格 + 状态 + 缩进对齐）。 */
function textStatuses(text: string): Map<string, ItemStatus> {
	const map = new Map<string, ItemStatus>();
	for (const line of text.split("\n")) {
		const m = /^ {2}(PASS|WARN|FAIL|NOT_RUN)\s+(\S+)\s{2,}(.*)$/.exec(line);
		if (m !== null) map.set(m[2] as string, m[1] as ItemStatus);
	}
	return map;
}

function jsonItems(text: string): DoctorItem[] {
	const parsed = JSON.parse(text) as DoctorReport;
	return parsed.items;
}

describe("doctor report（pi-onedev#176）", () => {
	it("总分三态：全 PASS = HEALTHY，任一 WARN = DEGRADED，基本认证读取失败 = UNHEALTHY", () => {
		expect(report().summary.verdict).toBe("HEALTHY");

		const warn = buildReport(
			rawReport(
				FULL.map(
					([id, s, d]) =>
						[id, id === "daemon.hello" ? "WARN" : s, d] as [string, ItemStatus, string]
				)
			),
			[]
		);
		expect(warn.summary.verdict).toBe("DEGRADED");

		const basicFail = buildReport(
			rawReport(
				FULL.map(
					([id, s, d]) => [id, id === "upstream.me" ? "FAIL" : s, d] as [string, ItemStatus, string]
				)
			),
			[]
		);
		expect(basicFail.summary.verdict).toBe("UNHEALTHY");

		// fail-closed：基本读取**没跑**（NOT_RUN）同样不能说 HEALTHY。
		const basicNotRun = buildReport(
			rawReport(
				FULL.map(
					([id, s, d]) =>
						[id, id === "upstream.me" ? "NOT_RUN" : s, d] as [string, ItemStatus, string]
				)
			),
			[]
		);
		expect(basicNotRun.summary.verdict).toBe("UNHEALTHY");
	});

	it("fail-closed：连 upstream.me 这一项都不存在时总分必须是 UNHEALTHY（不能默认健康）", () => {
		const noBasic = buildReport(
			rawReport(FULL.filter(([id]) => id !== "upstream.me").map(([id, s, d]) => [id, s, d])),
			[]
		);
		expect(noBasic.summary.verdict).toBe("UNHEALTHY");
	});

	it("汇总计数与 items 逐项相等（不允许另算一套）", () => {
		const r = buildReport(
			rawReport([
				["extension.surface", "PASS", "a"],
				["daemon.hello", "WARN", "b"],
				["config.file", "FAIL", "c"],
				["upstream.me", "PASS", "d"],
			]),
			[]
		);
		expect(r.summary).toEqual({
			verdict: "DEGRADED",
			total: 4,
			pass: 2,
			warn: 1,
			fail: 1,
			notRun: 0,
		});
		expect(r.summary.total).toBe(r.items.length);
	});

	it("🔴 同源：文本与 JSON 的 id → status 逐项相等，且 id 集合完全一致", () => {
		const r = report();
		const fromText = textStatuses(renderText(r));
		const fromJson = new Map(jsonItems(renderJson(r)).map((i) => [i.id, i.status]));
		expect([...fromText.keys()].sort()).toEqual([...fromJson.keys()].sort());
		expect([...fromText.entries()].sort()).toEqual([...fromJson.entries()].sort());
		expect(fromJson.size).toBe(r.items.length);
	});

	it("🔴 同源：JSON 的 items 与报告对象逐字段相等（detail/hint 不得在渲染层重算）", () => {
		const r = report();
		expect(jsonItems(renderJson(r))).toEqual(r.items);
		const text = renderText(r);
		for (const item of r.items) {
			expect(text, `文本缺少 ${item.id} 的 detail`).toContain(item.detail);
			if (item.hint !== "") expect(text, `文本缺少 ${item.id} 的 hint`).toContain(item.hint);
		}
		// 报告级注明也必须两边都在（口径提醒不是文本专属）。
		for (const note of r.notes) {
			expect(text).toContain(note);
			expect(renderJson(r)).toContain(note);
		}
	});

	it("🔴 篡改一项 status：文本与 JSON 必须同时跟着变（证明两边都读同一份对象）", () => {
		const r = report();
		const before = textStatuses(renderText(r)).get("daemon.hello");
		expect(before).toBe("PASS");
		r.items = r.items.map((i) => (i.id === "daemon.hello" ? { ...i, status: "FAIL" as const } : i));
		expect(textStatuses(renderText(r)).get("daemon.hello")).toBe("FAIL");
		expect(new Map(jsonItems(renderJson(r)).map((i) => [i.id, i.status])).get("daemon.hello")).toBe(
			"FAIL"
		);
	});

	it("🔴 渲染层不改写报告对象：深冻结后仍能渲染，且渲染前后报告逐字段相同", () => {
		const r = report();
		const snapshot = JSON.parse(JSON.stringify(r)) as DoctorReport;
		const deepFreeze = (value: unknown): void => {
			if (value === null || typeof value !== "object") return;
			for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
			Object.freeze(value);
		};
		deepFreeze(r);
		expect(() => renderText(r)).not.toThrow();
		expect(() => renderJson(r)).not.toThrow();
		expect(JSON.parse(JSON.stringify(r))).toEqual(snapshot);
		// 幂等：同一份报告渲染两次逐字节相同（渲染器没有内部状态/没有累积）。
		expect(renderText(r)).toBe(renderText(r));
		expect(renderJson(r)).toBe(renderJson(r));
	});

	it("🔴 单点脱敏：凭证出现在 detail/hint/notes 里时必须在 buildReport 里被抹掉", () => {
		const r = buildReport(
			{
				...rawReport([
					["upstream.me", "FAIL", `HTTP 401 for token ${TOKEN}`],
					["config.file", "WARN", "ok"],
				]),
				notes: [`上游原样回显了 ${TOKEN}`],
			},
			[TOKEN]
		);
		const json = renderJson(r);
		const text = renderText(r);
		for (const out of [json, text]) {
			expect(out).not.toContain(TOKEN);
			expect(out).toContain("***");
		}
		expect(r.items.find((i) => i.id === "upstream.me")?.detail).toContain("***");
		expect(r.items.find((i) => i.id === "upstream.me")?.hint ?? "").not.toContain(TOKEN);
	});

	it("--json 输出必须可被 JSON.parse（单行或多行都行，但不得混入人读横幅）", () => {
		const json = renderJson(report());
		expect(() => JSON.parse(json)).not.toThrow();
		expect(json.trimStart().startsWith("{")).toBe(true);
		expect(json.trimEnd().endsWith("}")).toBe(true);
	});
});
