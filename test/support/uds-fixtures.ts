/**
 * UDS 协议测试夹具（pi-onedev#172）。
 *
 * 🔴 临时 socket 目录一律落在 /mnt/tmp（施工纪律：禁止 /tmp；socket 与证据不进仓库）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { AccountDescriptor } from "../../src/protocol/messages.js";
import { OneDevError } from "../../src/runtime/error.js";
import type { FailureCause } from "../../src/runtime/failure.js";

/** 无 token 的规范化账号描述（生产形状：token 只存在于 daemon）。 */
export const ACCOUNT: AccountDescriptor = {
	configPath: "/mnt/tmp/pi-onedev-w2-evidence/config.json",
	selection: { kind: "explicit", accountName: "work" },
	server: "https://www.onedev.test",
	login: "alice",
	credential: { kind: "token" },
};

/** 构造 request 帧：payload 深一层合并，顶层用 overrides 覆盖。 */
export function requestFrame(
	payload: Record<string, unknown> = {},
	overrides: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		protocol: { major: 1, minor: 0 },
		id: "req-1",
		op: "request",
		payload: { account: ACCOUNT, method: "GET", path: "/issues", ...payload },
		...overrides,
	};
}

/** 结构化病因（本仓所有协议错误都挂在 OneDevError.cause 上，不进信封）。 */
export function causeOf(err: unknown): FailureCause | undefined {
	return err instanceof OneDevError ? err.cause : undefined;
}

/** 建一个 /mnt/tmp 下的临时目录 + socket 路径（用例自建自清）。 */
export function tempSocketPath(prefix: string): {
	dir: string;
	socketPath: string;
	cleanup: () => void;
} {
	// 临时目录的合法根：/mnt/tmp（施工纪律：禁止 /tmp；socket 与证据不进仓库）。
	const dir = mkdtempSync(path.join("/mnt/tmp", prefix));
	return {
		dir,
		socketPath: path.join(dir, "daemon.sock"),
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** 轮询等待一个事实（真实 socket 的时序断言用它，不用固定 sleep 猜时间）。 */
export async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor: 条件在超时内未成立");
		await new Promise((r) => setTimeout(r, 5));
	}
}

/** 可被 AbortSignal 打断的等待：handler 用它证明"服务端真的观测到了取消"。 */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error("aborted before start"));
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
