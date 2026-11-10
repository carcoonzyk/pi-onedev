import { randomUUID } from "node:crypto";
/**
 * daemon 进程入口（pi-onedev#173）。**只做编排**，生命周期在 runtime.ts、会话在 sessions/。
 *
 * 启动顺序（决议 #166 §1 的硬顺序）：
 *   1. 解析路径 + 建/校验运行时目录（0700、owner、拒 symlink）；
 *   2. **先拿所有权锁**——拿不到就退出（exit 17），绝不接触 socket；
 *   3. 拿锁之后才允许回收陈旧 socket / bind / chmod 0600；
 *   4. 等运行时结束（闲置退出或 SIGTERM/SIGINT 统一清理）。
 *
 * 退出码：0 正常 / 17 未获所有权锁 / 18 本地安全前置失败 / 19 其它失败。
 */
import { readFileSync } from "node:fs";
import { PROTOCOL_MAJOR } from "../protocol/limits.js";
import { OneDevError } from "../runtime/error.js";
import { acquireOwnershipLock, readLockOwner } from "./lock.js";
import { createDiagnosticLogger } from "./log.js";
import { ensureRuntimeDir, resolveDaemonPaths } from "./paths.js";
import { type ShutdownReport, startDaemon } from "./runtime.js";
import { createSecretSink } from "./secrets.js";

export const EXIT_LOST_OWNERSHIP = 17;
export const EXIT_INSECURE = 18;
export const EXIT_FAILED = 19;

function packageVersion(): string {
	try {
		const pkg = JSON.parse(
			readFileSync(new URL("../../package.json", import.meta.url), "utf8")
		) as {
			version?: unknown;
		};
		return typeof pkg.version === "string" ? pkg.version : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

function socketArg(argv: string[]): string | undefined {
	const idx = argv.indexOf("--socket");
	if (idx >= 0) return argv[idx + 1];
	return undefined;
}

function idleMsFrom(env: NodeJS.ProcessEnv): number {
	const raw = env.PI_ONEDEV_IDLE_MS;
	const parsed = raw === undefined ? Number.NaN : Number(raw);
	// 15 分钟是决议值；非法/缺省一律回落到它（不因为配置写错就永不退出）。
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 15 * 60 * 1000;
}

async function main(): Promise<number> {
	const env = process.env;
	const instanceId = randomUUID();
	const paths = resolveDaemonPaths({ env, socketPath: socketArg(process.argv.slice(2)) });
	// 凭证登记处（轮 2 / P2-2）：**在第一条日志之前**就用启动环境里的 token 打底，
	// 于是连"启动失败"这种最早期的日志也不会把 env token 写进盘（见 daemon-log-redaction 守卫）。
	// 之后 SessionStore 每解析出一把密钥都往同一处登记 ⇒ 日志脱敏与错误脱敏读同一份事实。
	const secrets = createSecretSink(env.PI_ONEDEV_TOKEN === undefined ? [] : [env.PI_ONEDEV_TOKEN]);
	const log = createDiagnosticLogger({
		filePath: env.PI_ONEDEV_DAEMON_LOG,
		secrets: () => secrets.all(),
	});
	log("daemon-boot", { instanceId, pid: process.pid, socketPath: paths.socketPath });
	try {
		ensureRuntimeDir(paths.runtimeDir);
		// 旧锁诊断（轮 4 / W-4）：盘上的锁如果是旧版本写的（没有 startTicks），判据只能 fail-closed
		// ——"无法证明是不是同一条生命"就当成活锁，pid 复用下会表现为**永久**启动失败（exit 17）。
		// 行为是对的（响亮失败优于双开），但对用户是死路：W6 doctor 需要一条可执行指引。
		// 这里只记录**事实**（缺哪个字段、持有者是谁），不修改锁、不抢锁、不碰 socket。
		const previousOwner = readLockOwner(paths.lockPath);
		if (
			previousOwner !== null &&
			previousOwner.pid !== process.pid &&
			previousOwner.startTicks === null
		)
			log("daemon-lock-legacy", {
				instanceId,
				lockPath: paths.lockPath,
				ownerPid: previousOwner.pid,
				ownerStartedAt: previousOwner.startedAt,
				missing: "startTicks",
				hint: "ownership lock was written by an older daemon version (no startTicks / process start ticks): this process cannot prove whether the recorded pid is the same life, so it fails closed. Remove the lock file only if no daemon is running (check the pid above).",
			});
		const lock = await acquireOwnershipLock({ lockPath: paths.lockPath, instanceId });
		if (lock === null) {
			log("daemon-lost-ownership", { instanceId, pid: process.pid });
			return EXIT_LOST_OWNERSHIP;
		}
		// 只用于不兼容性测试：把本 daemon 说成另一个协议 major（生产恒为 PROTOCOL_MAJOR）。
		const override = Number(env.PI_ONEDEV_PROTOCOL_MAJOR);
		const daemon = await startDaemon({
			paths,
			instanceId,
			serverVersion: packageVersion(),
			idleMs: idleMsFrom(env),
			env,
			log,
			secrets,
			protocolMajor: Number.isInteger(override) ? override : PROTOCOL_MAJOR,
		});
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
		const onSignal = (signal: NodeJS.Signals): void => {
			log("daemon-signal", { instanceId, signal });
			void daemon.shutdown(`signal:${signal}`);
		};
		for (const signal of signals) process.once(signal, () => onSignal(signal));
		const report: ShutdownReport = await daemon.stopped;
		lock.release();
		log("daemon-exit", { instanceId, reason: report.reason, drained: report.drained });
		return 0;
	} catch (err) {
		const insecure = err instanceof OneDevError && err.cause?.code === "DAEMON_SOCKET_INSECURE";
		const code = insecure ? EXIT_INSECURE : EXIT_FAILED;
		log("daemon-fatal", {
			instanceId,
			exitCode: code,
			cause: err instanceof OneDevError ? (err.cause?.code ?? null) : null,
			message: err instanceof Error ? err.message : String(err),
		});
		return code;
	}
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	() => {
		process.exitCode = EXIT_FAILED;
	}
);
