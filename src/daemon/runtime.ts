/**
 * daemon 运行时装配（pi-onedev#173）：把 W2 的协议骨架接上真会话 + 生命周期。
 *
 * 退出顺序（决议 #166 §4，顺序本身是判据）：
 *   1. 停止接受新连接（`stopAccepting`，立即生效）；
 *   2. 排空进行中请求（有界 grace；超时则强制断开，但**不假装成功**）；
 *   3. 断开剩余连接并关闭协议服务端（`removeSocketOnClose:false`：骨架不许无条件 unlink）；
 *   4. **校验**锁文件 owner.instanceId === 自己 && socket inode 未被换掉，才删 socket；
 *   5. 锁文件**不删**（避免 inode 竞争）；只关 fd（由 lock.release 负责）。
 */
import { writeFileSync } from "node:fs";
import { PROTOCOL_MAJOR, PROTOCOL_MINOR } from "../protocol/limits.js";
import { sanitizeCredential } from "../runtime/http-wire.js";
import {
	DOWNLOAD_TTL_MS,
	resolveDownloadRoot,
	sweepDownloadRoot,
} from "../runtime/site-download.js";
import { createSessionHandlers } from "../sessions/handlers.js";
import { SessionStore } from "../sessions/store.js";
import { type ProtocolServer, createProtocolServer } from "../uds/server.js";
import { sessionDiagnostic } from "./diagnostics.js";
import { IdleLease } from "./lease.js";
import { readLockOwner } from "./lock.js";
import type { DiagnosticLogger } from "./log.js";
import type { DaemonPaths } from "./paths.js";
import type { SecretSink } from "./secrets.js";
import {
	type SocketIdentity,
	type SocketSecurity,
	enforceSocketFileSecurity,
	prepareSocketFile,
	removeSocketFileIfOwned,
} from "./socket-file.js";

export interface StartDaemonOptions {
	paths: DaemonPaths;
	instanceId: string;
	serverVersion: string;
	idleMs: number;
	env?: NodeJS.ProcessEnv;
	protocolMajor?: number;
	log?: DiagnosticLogger;
	/** 凭证登记处（`main.ts` 注入；缺省自建）。日志与错误脱敏读同一份。 */
	secrets?: SecretSink;
	/** 排空进行中请求的宽限（默认 2000ms；测试可压到 200ms）。 */
	drainGraceMs?: number;
	/** 租约/状态 tick（默认 idleMs/4 夹在 25..500ms）。 */
	tickMs?: number;
}

export interface ShutdownReport {
	reason: string;
	drained: boolean;
	connectionsAtExit: number;
	activeAtExit: number;
	socketRemoved: boolean;
	socketRemovalReason: string | null;
	lockOwnerInstanceId: string | null;
	lockFileKept: boolean;
}

export interface RunningDaemon {
	readonly instanceId: string;
	readonly socketPath: string;
	readonly security: SocketSecurity;
	readonly stopped: Promise<ShutdownReport>;
	shutdown(reason: string): Promise<ShutdownReport>;
	state(): Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startDaemon(opts: StartDaemonOptions): Promise<RunningDaemon> {
	const { paths, instanceId, serverVersion } = opts;
	const env = opts.env ?? process.env;
	const log = opts.log ?? (() => {});
	const replaced = prepareSocketFile(paths.socketPath);
	const store = new SessionStore({
		env,
		...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
		// 🔴 代际回收的诊断出口（pi-onedev#174 裁决 A「失败留诊断」）：agent.close() 失败或
		// 超宽限 destroy 必须留痕。这里的 log 已经过 SecretSink 脱敏（见文件头的 redact 注释），
		// 池的 detail 只含 origin/错误文本，不含凭证。
		//
		// 轮 3 / P1-1：映射抽成 `sessionDiagnostic(log)`（可被单测直接调用），**不再**写成
		// 内联字面量——内联形态只能被"属性名出现过"的文本判据检查，回调整体换成 `() => {}`
		// 时 census 与行为用例同时全绿（reviewer 实测 18/18），缺陷可原样回归。
		onDiagnostic: sessionDiagnostic(log),
	});
	// pi-onedev#192：临时下载根的 TTL 清扫（启动一次；每次下载前 site-download 自己再扫一次）。
	// 失败不拖垮启动：清扫是卫生，不是数据路径 —— 但必须留痕（诊断日志里看得见）。
	const downloadRoot = resolveDownloadRoot(env);
	try {
		const swept = await sweepDownloadRoot(downloadRoot, { ttlMs: DOWNLOAD_TTL_MS });
		log("daemon-download-sweep", { root: downloadRoot, ...swept });
	} catch (err) {
		log("daemon-download-sweep-failed", {
			root: downloadRoot,
			message: err instanceof Error ? err.message : String(err),
		});
	}
	const lease = new IdleLease(opts.idleMs);
	const startedAt = new Date().toISOString();
	const protocolMajor = opts.protocolMajor ?? PROTOCOL_MAJOR;
	let proto: ProtocolServer | null = null;
	let writes = 0;

	const stateRecord = (phase: string): Record<string, unknown> => ({
		instanceId,
		pid: process.pid,
		socketPath: paths.socketPath,
		protocolMajor,
		protocolMinor: PROTOCOL_MINOR,
		serverVersion,
		startedAt,
		phase,
		connections: lease.snapshot().connections,
		activeRequests: lease.snapshot().activeRequests,
		updatedAt: new Date().toISOString(),
	});
	const writeState = (phase: string): void => {
		writes += 1;
		try {
			writeFileSync(paths.statePath, `${JSON.stringify(stateRecord(phase))}\n`, { mode: 0o600 });
		} catch {
			// 状态旁文件是可观测性，不是数据路径：写不了也不能拖垮 daemon。
		}
	};

	const redact = (text: string): string => sanitizeCredential(text, store.knownSecrets());
	const handlers = createSessionHandlers(
		store,
		() => ({
			connections: proto?.connectionCount() ?? 0,
			activeRequests: proto?.activeRequestCount() ?? 0,
			extra: {
				lease: lease.snapshot(),
				stateWrites: writes,
				replacedStaleSocket: replaced.replaced,
			},
		}),
		redact
	);

	proto = await createProtocolServer({
		socketPath: paths.socketPath,
		instanceId,
		serverVersion,
		handlers,
		redact,
		protocolMajor,
		removeSocketOnClose: false,
	});
	const security = enforceSocketFileSecurity(paths.socketPath);
	const identity: SocketIdentity = security.identity;
	log("daemon-started", {
		instanceId,
		pid: process.pid,
		socketPath: paths.socketPath,
		socketMode: security.mode,
		socketIno: identity.ino,
		replacedStale: replaced.replaced,
		idleMs: opts.idleMs,
		protocolMajor,
	});

	const tickMs = opts.tickMs ?? Math.min(500, Math.max(25, Math.floor(opts.idleMs / 4)));
	const drainGraceMs = opts.drainGraceMs ?? 2000;
	let stopping = false;
	let resolveStopped: (report: ShutdownReport) => void = () => {};
	const stopped = new Promise<ShutdownReport>((resolve) => {
		resolveStopped = resolve;
	});

	const shutdown = async (reason: string): Promise<ShutdownReport> => {
		if (stopping) return stopped;
		stopping = true;
		clearInterval(timer);
		// 1) 停止接受新连接
		proto?.stopAccepting();
		// 2) 排空进行中请求（有界）
		const deadline = Date.now() + drainGraceMs;
		while (proto !== null && proto.activeRequestCount() > 0 && Date.now() < deadline)
			await sleep(10);
		const activeAtExit = proto?.activeRequestCount() ?? 0;
		const connectionsAtExit = proto?.connectionCount() ?? 0;
		const drained = activeAtExit === 0;
		if (!drained) log("shutdown-drain-timeout", { reason, activeAtExit, drainGraceMs });
		// 3) 断开连接并关闭（骨架不 unlink）
		await proto?.close();
		// 4) 校验 instanceId + inode 后才删 socket
		const owner = readLockOwner(paths.lockPath);
		const lockOwnerInstanceId = owner?.instanceId ?? null;
		let report: ShutdownReport = {
			reason,
			drained,
			connectionsAtExit,
			activeAtExit,
			socketRemoved: false,
			socketRemovalReason: null,
			lockOwnerInstanceId,
			lockFileKept: true,
		};
		if (lockOwnerInstanceId !== instanceId) {
			report = { ...report, socketRemovalReason: "lock-owner-is-not-me" };
		} else {
			const removal = removeSocketFileIfOwned(paths.socketPath, identity);
			report = {
				...report,
				socketRemoved: removal.removed,
				socketRemovalReason: removal.reason ?? null,
			};
		}
		writeState("stopped");
		// W4（#174）：每代的 scoped 池是异步回收的，shutdown 必须真的等它关完
		// （同步"调用即忘"会让 daemon 在自己的退出路径上假装清理完成）。
		await store.disposeAll();
		log("daemon-stopped", { ...report, pid: process.pid });
		resolveStopped(report);
		return report;
	};

	const timer = setInterval(() => {
		if (proto === null) return;
		lease.noteConnections(proto.connectionCount());
		lease.noteActiveRequests(proto.activeRequestCount());
		if (!stopping) writeState("running");
		if (lease.shouldExit()) void shutdown("idle");
	}, tickMs);
	timer.unref();

	writeState("running");

	return {
		instanceId,
		socketPath: paths.socketPath,
		security,
		stopped,
		shutdown,
		state: () => ({ ...stateRecord(stopping ? "stopped" : "running"), lease: lease.snapshot() }),
	};
}
