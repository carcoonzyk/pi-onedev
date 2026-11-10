import { ensureDaemon } from "../daemon/ensure.js";
/**
 * daemon 与上游的只读探测（pi-onedev#176 第 3/6 层）。
 *
 * 三条边界（决议 #170 §2）：
 *  1. 未运行时允许**标准 JIT**（ensureDaemon）并标注"由 doctor 启动"；
 *  2. 已在运行时只做 hello / 状态查询 / 一次只读 me ——**不续租**、不删 socket、不改权限；
 *  3. major 不兼容 / 本地不安全 ⇒ **不**走 JIT 替换，原样报结构化失败。
 */
import { currentUid } from "../daemon/fs-errors.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import { probeDaemon } from "../daemon/probe.js";
import type { HelloAck, RuntimeStatus } from "../protocol/messages.js";
import { makeClient } from "../tool-runtime.js";
import {
	type StructuredError,
	detailsOf,
	lstatOrNull,
	structured,
	withTimeout,
} from "./gather-util.js";
import type { DaemonFacts } from "./layers/daemon.js";
import type { UpstreamFacts } from "./layers/upstream.js";
import { type ClientObservation, readObservation } from "./observation.js";
import {
	type LeaseView,
	type SessionView,
	type StatusView,
	parseStatusView,
} from "./status-view.js";

export interface ProbeTimeouts {
	meMs: number;
	statusMs: number;
	helloMs: number;
	jitMs: number;
}

export interface DaemonProbe {
	daemon: DaemonFacts;
	/** hello 成功时的 ack（= 可以去建客户端）。 */
	hello: HelloAck | null;
}

export async function probeDaemonLayer(timeouts: ProbeTimeouts): Promise<DaemonProbe> {
	const paths = resolveDaemonPaths();
	const dirStat = lstatOrNull(paths.runtimeDir);
	const socketBefore = lstatOrNull(paths.socketPath);
	const probe = await probeDaemon(paths.socketPath, timeouts.helloMs);

	let startedByDoctor = false;
	let ensureError: StructuredError | null = null;
	let hello: HelloAck | null = probe.status === "ready" ? probe.ack : null;
	if (probe.status === "absent") {
		// 标准 JIT 体检：无 socket 不是故障，但报告必须显著标注"由 doctor 启动"。
		startedByDoctor = true;
		try {
			const ensured = await ensureDaemon({
				socketPath: paths.socketPath,
				timeoutMs: timeouts.jitMs,
			});
			hello = {
				protocolMajor: ensured.protocolMajor,
				protocolMinor: ensured.protocolMinor,
				instanceId: ensured.instanceId,
				serverVersion: ensured.serverVersion,
			};
		} catch (err) {
			ensureError = structured(err);
		}
	}
	const socketAfter = lstatOrNull(paths.socketPath);
	return {
		hello,
		daemon: {
			runtimeDir: paths.runtimeDir,
			dir:
				dirStat === null
					? null
					: {
							mode: dirStat.mode,
							isDirectory: dirStat.isDirectory,
							isSymlink: dirStat.isSymlink,
							uidMatches: dirStat.uid === currentUid(),
						},
			socketPath: paths.socketPath,
			socket:
				socketAfter === null
					? null
					: {
							mode: socketAfter.mode,
							isSocket: socketAfter.isSocket,
							isSymlink: socketAfter.isSymlink,
						},
			socketExistedBefore: socketBefore !== null,
			probe: {
				status: probe.status,
				...(probe.status === "insecure"
					? { detail: probe.error.message }
					: probe.status === "absent"
						? { detail: probe.detail }
						: {}),
			},
			startedByDoctor,
			ensureError,
			hello,
			// uptime 只由 runtime.status 回答；它在下一阶段才被填上（这里是真实缺席）。
			uptimeMs: null,
		},
	};
}

export interface ClientProbe {
	attempted: boolean;
	upstream: UpstreamFacts;
	observation: ClientObservation | null;
	status: RuntimeStatus | null;
	statusError: StructuredError | null;
	sessions: SessionView[] | null;
	lease: LeaseView | null;
}

/**
 * 复用**业务客户端唯一入口** `makeClient`：doctor 不另建旁路（决议 #170 §4）。
 * 只做三件事：一次 `me`（有界）、一次 `runtime.status`（有界）、读一次连接级观测（纯读）。
 */
export async function probeClientLayer(
	accountParam: string | undefined,
	hello: HelloAck | null,
	configOk: boolean,
	timeouts: ProbeTimeouts
): Promise<ClientProbe> {
	const empty: ClientProbe = {
		attempted: false,
		upstream: {
			attempted: false,
			latencyMs: null,
			timeoutMs: timeouts.meMs,
			doctorTimedOut: false,
			error: null,
			identity: null,
		},
		observation: null,
		status: null,
		statusError: null,
		sessions: null,
		lease: null,
	};
	if (hello === null || !configOk) return empty;

	let client: Awaited<ReturnType<typeof makeClient>> | null = null;
	let meError: UpstreamFacts["error"] = null;
	let identity: { id?: number | string; name?: string } | null = null;
	let latencyMs: number | null = null;
	let doctorTimedOut = false;
	let status: RuntimeStatus | null = null;
	let statusError: StructuredError | null = null;
	try {
		client = await makeClient(accountParam);
	} catch (err) {
		// 客户端都建不起来（配置/daemon 前置失败）：me 记为"尝试过但失败"，如实上报病因。
		meError = detailsOf(err);
		statusError = structured(err);
	}
	if (client === null) {
		return {
			...empty,
			attempted: true,
			upstream: { ...empty.upstream, attempted: true, error: meError },
			statusError,
		};
	}

	const controller = new AbortController();
	const timer = setTimeout(() => {
		doctorTimedOut = true;
		controller.abort(new Error("doctor me timeout"));
	}, timeouts.meMs);
	const started = performance.now();
	try {
		const user = (await client.me(controller.signal)) as { id?: number | string; name?: string };
		identity = {
			...(user.id === undefined ? {} : { id: user.id }),
			...(user.name === undefined ? {} : { name: user.name }),
		};
	} catch (err) {
		meError = detailsOf(err);
	} finally {
		clearTimeout(timer);
		latencyMs = performance.now() - started;
	}

	// SAFETY: 契约（OneDevClientContract）不含 runtimeStatus——它是 UDS 客户端的诊断面成员。
	// 这里按"能力是否在场"探测，而不是假设某个具体类：缺席时如实落 RUNTIME_STATUS_UNSUPPORTED。
	const statusFn = (client as unknown as { runtimeStatus?: () => Promise<RuntimeStatus> })
		.runtimeStatus;
	if (typeof statusFn === "function") {
		try {
			status = await withTimeout(statusFn.call(client), timeouts.statusMs, "runtime.status");
		} catch (err) {
			statusError = structured(err);
		}
	} else {
		statusError = { code: "RUNTIME_STATUS_UNSUPPORTED", message: "客户端没有 runtimeStatus()" };
	}
	const observation = readObservation(client);
	// doctor 的连接不该在 daemon 侧留下"一直连着"的客户端（关闭本身不续租）。
	try {
		// SAFETY: close() 在契约之外（生命周期方法）；按能力探测，缺席即跳过（不是错误）。
		(client as unknown as { close?: () => void }).close?.();
	} catch {
		// 关闭失败不隐藏任何诊断：连接由 daemon 侧自行回收。
	}

	const view: StatusView | null = status === null ? null : parseStatusView(status.detail);
	const shapeError: StructuredError | null =
		status !== null && view === null
			? { code: "STATUS_SHAPE", message: "runtime.status.detail 形状不可识别（fail-closed）" }
			: null;
	return {
		attempted: true,
		upstream: {
			attempted: true,
			latencyMs,
			timeoutMs: timeouts.meMs,
			doctorTimedOut,
			error: meError,
			identity,
		},
		observation,
		status,
		statusError: statusError ?? shapeError,
		sessions: view?.sessions ?? null,
		lease: view?.lease ?? null,
	};
}
