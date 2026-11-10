/**
 * daemon 诊断日志（pi-onedev#173）：**仅在显式设置 `PI_ONEDEV_DAEMON_LOG` 时**落盘 JSONL。
 *
 * 存在的理由：daemon 是 detached + stdio:"ignore" 的，出问题时没有任何可读痕迹；而 W3 的
 * 生命周期断言（退出原因、排空、socket 删除裁决）必须能被复核。日志本身是**证据面**，
 * 因此：每条消息先过 mask（凭证永不入日志），写失败一律吞掉（日志坏了不能拖垮 daemon）。
 */
import { appendFileSync } from "node:fs";
import { sanitizeCredential } from "../runtime/http-wire.js";

export type DiagnosticLogger = (event: string, data?: Record<string, unknown>) => void;

export interface LoggerOptions {
	filePath?: string;
	mask?: (text: string) => string;
	/**
	 * 凭证提供者（`SecretSink.all`）：**每条日志**现取一次，命中的片段替换成 `***`。
	 *
	 * 🔴 为什么不是一次性注入字符串数组：daemon 在生命周期里会不断解析出新的密钥
	 * （换代、401 刷新、多账号），注入式的快照必然落后于真实集合。轮 2 / P2-2 之前这里
	 * 根本没有脱敏（默认 mask 是恒等函数），`main.ts` 的 err.message 原样落盘。
	 */
	secrets?: () => readonly string[];
	now?: () => number;
}

export function createDiagnosticLogger(opts: LoggerOptions = {}): DiagnosticLogger {
	const filePath = opts.filePath;
	if (filePath === undefined || filePath.length === 0) return () => {};
	const now = opts.now ?? Date.now;
	const mask = (text: string): string => {
		const masked = opts.mask === undefined ? text : opts.mask(text);
		const secrets = opts.secrets?.() ?? [];
		// 🔴 凭证脱敏（无长度地板）：4 字符的 token 也是 token（轮 3 / W-2）。
		return secrets.length === 0 ? masked : sanitizeCredential(masked, [...secrets]);
	};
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
