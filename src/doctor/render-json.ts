/**
 * JSON 渲染层（pi-onedev#176）：报告对象的**逐字段序列化**，零加工。
 *
 * 这里不计算任何状态/汇总（那是 report.ts 的事）：多算一次就等于开了第二条真相源，
 * 而 JSON 恰恰是机器消费方唯一看到的那一面。
 */
import type { DoctorReport } from "./types.js";

export function renderJson(report: DoctorReport): string {
	return JSON.stringify(report, null, 2);
}
