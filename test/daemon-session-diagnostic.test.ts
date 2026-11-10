/**
 * 代际回收诊断 → daemon 日志事件（pi-onedev#174 轮 3 / P1-1）。
 *
 * ---------------------------------------------------------------------------
 * 为什么这条单测就是 P1-1 的修复（而不是"再写一遍 census"）
 * ---------------------------------------------------------------------------
 * 轮 2 reviewer 的原子变异把 `runtime.ts` 里的内联回调体换成 `() => {}`：属性名还在，
 * 文本判据照样命中，18/18 行为用例全绿 ⇒ "close 失败零诊断"可原样回归。
 * 所以判据必须落在**这个映射真的写出一条什么形状的事件**上：
 *   - 事件名 = `session-diagnostic`；
 *   - 载荷 = {kind, scopeKey, generation, detail} **恰好四个键**（删 detail、塞新字段都红）；
 *   - detail 是诊断原文（不是摘要、不是空串）；
 *   - 每条诊断都要落地（不是只映射第一条）。
 * census 侧再由 `pool-wiring.guard` 钉住 `onDiagnostic: sessionDiagnostic(log)` 的精确组合，
 * 两条合起来：改回调体 ⇒ census 红；改映射 ⇒ 本文件红。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SESSION_DIAGNOSTIC_EVENT, sessionDiagnostic } from "../src/daemon/diagnostics.js";
import { type DiagnosticLogger, createDiagnosticLogger } from "../src/daemon/log.js";
import type { SessionDiagnostic } from "../src/sessions/model.js";

const DIRS: string[] = [];
afterAll(() => {
	for (const dir of DIRS) rmSync(dir, { recursive: true, force: true });
});

interface Recorded {
	event: string;
	data: Record<string, unknown> | undefined;
}

function recorder(): { log: DiagnosticLogger; events: Recorded[] } {
	const events: Recorded[] = [];
	const log: DiagnosticLogger = (event, data) => {
		events.push({ event, data });
	};
	return { log, events };
}

function diag(over: Partial<SessionDiagnostic> = {}): SessionDiagnostic {
	return {
		kind: "pool-close-error",
		scopeKey: "cfg:/mnt/tmp/x/config.json#work",
		generation: 7,
		detail: "transport.close rejected: close boom",
		...over,
	};
}

describe("guard: 代际回收诊断 → daemon 日志（唯一映射点，轮 3 / P1-1）", () => {
	it("映射出事件 session-diagnostic 与恰好四个字段（detail 原文，不多不少）", () => {
		const { log, events } = recorder();
		sessionDiagnostic(log)(diag());

		expect(events).toHaveLength(1);
		expect(events[0]?.event).toBe("session-diagnostic");
		expect(SESSION_DIAGNOSTIC_EVENT).toBe("session-diagnostic");
		expect(events[0]?.data).toEqual({
			kind: "pool-close-error",
			scopeKey: "cfg:/mnt/tmp/x/config.json#work",
			generation: 7,
			detail: "transport.close rejected: close boom",
		});
		// 键集显式点名：删掉 detail（reviewer 列出的第二种逃逸）会在这里先红一次。
		expect(Object.keys(events[0]?.data ?? {}).sort()).toEqual([
			"detail",
			"generation",
			"kind",
			"scopeKey",
		]);
	});

	it("每条诊断都落地（不是只映射第一条），且逐条保留自己的 generation/detail", () => {
		const { log, events } = recorder();
		const emit = sessionDiagnostic(log);
		emit(diag({ generation: 1, detail: "first" }));
		emit(diag({ generation: 2, detail: "second" }));

		expect(events.map((e) => e.data?.generation)).toEqual([1, 2]);
		expect(events.map((e) => e.data?.detail)).toEqual(["first", "second"]);
	});

	it("端到端落盘：真实 JSONL 里 detail 逐字可见（映射 + logger 脱敏链是接通的）", () => {
		const dir = mkdtempSync("/mnt/tmp/w4-diag-map-");
		DIRS.push(dir);
		const file = path.join(dir, "daemon.jsonl");
		const log = createDiagnosticLogger({
			filePath: file,
			secrets: () => ["tok-should-not-appear"],
		});
		sessionDiagnostic(log)(diag({ detail: "agent.close exceeded 25ms; destroyed" }));

		const line = JSON.parse(readFileSync(file, "utf8").trim()) as Record<string, unknown>;
		expect(line.event).toBe("session-diagnostic");
		expect(line.kind).toBe("pool-close-error");
		expect(line.scopeKey).toBe("cfg:/mnt/tmp/x/config.json#work");
		expect(line.generation).toBe(7);
		expect(line.detail).toBe("agent.close exceeded 25ms; destroyed");
	});
});
