/**
 * 人读渲染层（pi-onedev#176）：只排版，**不判定**。
 *
 * 每一行 `  <STATUS>  <id>  <detail>` 是稳定契约：`--json` 的机器报告与这份文本逐项
 * status 相等（守卫按这个正则对账）。hint 换行缩进显示，报告级注明（notes）单独成块。
 */
import type { DoctorItem, DoctorReport } from "./types.js";

const LAYERS: ReadonlyArray<readonly [string, readonly string[]]> = [
	["扩展与注册面", ["extension.surface", "extension.tools"]],
	["配置", ["config.file", "config.parse"]],
	["UDS 与 daemon", ["daemon.dir", "daemon.socket", "daemon.hello"]],
	["账号会话与凭证", ["account.identity", "account.session", "account.credential"]],
	["并发与网络", ["runtime.capacity", "runtime.me", "runtime.recent-error"]],
	["协议观测", ["protocol.violations", "protocol.evicted-late", "protocol.evicted-overflowed"]],
	["上游", ["upstream.me"]],
];

function itemLine(item: DoctorItem): string[] {
	const lines = [`  ${item.status.padEnd(8)}${item.id.padEnd(30)}${item.detail}`];
	if (item.hint !== "") lines.push(`      ↳ ${item.hint}`);
	return lines;
}

export function renderText(report: DoctorReport): string {
	const out: string[] = [];
	out.push(`pi-onedev doctor · ${report.summary.verdict}`);
	out.push(`  账号      ${report.account === "" ? "<未解析>" : report.account}`);
	out.push(`  服务端    ${report.server === "" ? "<未知>" : report.server}`);
	out.push(`  配置文件  ${report.configPath}`);
	out.push(`  生成时间  ${report.generatedAt}`);
	if (report.daemonStartedByDoctor)
		out.push("  ⚠ daemon 原本未运行：本次由 **doctor 的标准 JIT 路径**启动（不是既有 daemon）");
	const byId = new Map(report.items.map((item) => [item.id, item]));
	for (const [title, ids] of LAYERS) {
		out.push("");
		out.push(`[${title}]`);
		for (const id of ids) {
			const item = byId.get(id);
			// 缺席的项不静默跳过：文本与 JSON 的 id 集合必须一致（缺席即报告缺陷）。
			if (item === undefined)
				out.push(`  NOT_RUN ${id}${" ".repeat(Math.max(1, 30 - id.length))}报告里缺这一项`);
			else out.push(...itemLine(item));
		}
	}
	const known = new Set(LAYERS.flatMap(([, ids]) => ids));
	for (const item of report.items) if (!known.has(item.id)) out.push(...itemLine(item));
	if (report.notes.length > 0) {
		out.push("");
		out.push("[注明]");
		for (const note of report.notes) out.push(`  · ${note}`);
	}
	out.push("");
	out.push(
		`汇总：${report.summary.total} 项 · PASS ${report.summary.pass} / WARN ${report.summary.warn} / FAIL ${report.summary.fail} / NOT_RUN ${report.summary.notRun} → ${report.summary.verdict}`
	);
	return out.join("\n");
}
