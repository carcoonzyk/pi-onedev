/**
 * daemon 诊断日志（pi-onedev#173）：**仅在显式设置 `PI_ONEDEV_DAEMON_LOG` 时**落盘 JSONL。
 *
 * 存在的理由：daemon 是 detached + stdio:"ignore" 的，出问题时没有任何可读痕迹；而 W3 的
 * 生命周期断言（退出原因、排空、socket 删除裁决）必须能被复核。日志本身是**证据面**，
 * 因此：每条消息先过 mask（凭证永不入日志），写失败一律吞掉（日志坏了不能拖垮 daemon）。
 */
import { appendFileSync } from "node:fs";

export type DiagnosticLogger = (event: string, data?: Record<string, unknown>) => void;

export interface LoggerOptions {
	filePath?: string;
	mask?: (text: string) => string;
	now?: () => number;
}

export function createDiagnosticLogger(opts: LoggerOptions = {}): DiagnosticLogger {
	const filePath = opts.filePath;
	if (filePath === undefined || filePath.length === 0) return () => {};
	const mask = opts.mask ?? ((text: string) => text);
	const now = opts.now ?? Date.now;
	return (event, data) => {
		try {
			let line: string;
			try {
				line = JSON.stringify({ at: new Date(now()).toISOString(), event, ...(data ?? {}) });
			} catch {
				line = JSON.stringify({
					at: new Date(now()).toISOString(),
					event,
					data: "<unserializable>",
				});
			}
			appendFileSync(filePath, `${mask(line)}\n`, { mode: 0o600 });
		} catch {
			// 证据面坏了不影响运行时：这是日志，不是数据路径。
		}
	};
}
