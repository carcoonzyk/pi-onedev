/**
 * 采集（pi-onedev#176）：把**只读**事实收齐，再交给纯映射层（layers/*）出报告项。
 *
 * 全程四条硬约束（写入层就是这条链的验收面）：
 *  1. **不写**：不删 socket、不改配置、不改权限、不 invalidate、不 reload、不调池参数；
 *  2. **每项有界**：配置/权限是同步 lstat/read（毫秒级）；hello 有 probe 超时；me 与
 *     runtime.status 各有独立超时预算，任一超时都不拖住其余项；
 *  3. **单项失败不阻断其余项**：所有 I/O 失败都被收成结构化事实，绝不让一个 throw 结束体检；
 *  4. **不续租**：doctor 只做 hello / 状态查询 / 一次只读 me。daemon 的闲置租约只在"有连接
 *     且真的做过工作"时重置（`IdleLease.noteWork`），doctor 不触发它 ⇒ 跑完后 idle 起点
 *     不变、uptime 继续单调（回归用例见 test/doctor-matrix.test.ts）。
 *
 * 三段 I/O 各自成模块：`gather-config`（解析链）/ `gather-probe`（daemon 与上游）/ 本文件
 * （类型、装配、报告级注明）。这里只做装配。
 */
import { accountNameOf, intakeConfig } from "./gather-config.js";
import { probeClientLayer, probeDaemonLayer } from "./gather-probe.js";
import { loadedModulePath, packageVersion } from "./gather-util.js";
import type { AccountFacts } from "./layers/account.js";
import type { DaemonFacts } from "./layers/daemon.js";
import type { ProtocolFacts } from "./layers/protocol.js";
import type { RuntimeFacts } from "./layers/runtime.js";
import type { ConfigFacts } from "./layers/setup.js";
import type { UpstreamFacts } from "./layers/upstream.js";
import type { LeaseView, SessionView } from "./status-view.js";
import type { ProbeFact } from "./types.js";

export interface Timeouts {
	/** me 的 doctor 侧超时（默认 8000ms；底层上游另有自己的 headers/body 超时）。 */
	meMs: number;
	/** runtime.status 超时（默认 3000ms）。 */
	statusMs: number;
	/** probe/hello 超时（默认 1500ms，由 probeDaemon 内部使用）。 */
	helloMs: number;
	/** JIT 启动等待上限（默认 15000ms；标准 JIT 路径自身的预算）。 */
	jitMs: number;
}

const DEFAULT_TIMEOUTS: Timeouts = {
	meMs: 8_000,
	statusMs: 3_000,
	helloMs: 1_500,
	jitMs: 15_000,
};

export interface GatherOptions {
	account?: string | undefined;
	toolNames: readonly string[] | null;
	timeouts: Partial<Timeouts>;
	now: () => number;
}

export interface DoctorFacts {
	generatedAt: string;
	accountName: string;
	server: string;
	configPath: string;
	startedByDoctor: boolean;
	secrets: string[];
	notes: string[];
	surface: { version: string; modulePath: string; toolNames: readonly string[] | null };
	config: ConfigFacts;
	daemon: DaemonFacts;
	account: AccountFacts;
	runtime: RuntimeFacts;
	protocol: ProtocolFacts;
	upstream: UpstreamFacts;
	lease: LeaseView | null;
	sessions: SessionView[] | null;
}

/** 报告级注明（文本与 JSON 同源）：口径提醒 + 生命周期标注，永远含溢出口径那一句。 */
function notesFor(
	startedByDoctor: boolean,
	helloKnown: boolean,
	evictedOverflowed: boolean
): string[] {
	const notes = [
		"protocolViolations 在淘汰窗口溢出发生后**可能**含合法晚到帧（单向 latch，是可能性而不是精确归因）；它与 protocol.evicted-late 是两本账。",
	];
	if (startedByDoctor)
		notes.push(
			"daemon 原本未运行：本次由 **doctor 的标准 JIT 路径**启动（doctor 不续租、不删 socket、不改配置、不 invalidate）。"
		);
	else if (helloKnown)
		notes.push("daemon 已在运行：本次只做只读握手与状态查询，未续租（不改变生命周期状态机）。");
	if (evictedOverflowed)
		notes.push("本次会话连接的淘汰窗口已溢出（latch）：protocolViolations 的解读需按 WARN 口径。");
	return notes;
}

export async function gather(opts: GatherOptions): Promise<DoctorFacts> {
	const env = process.env;
	const timeouts: Timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
	const intake = intakeConfig(opts.account, env);
	const daemonProbe = await probeDaemonLayer(timeouts);
	const client = await probeClientLayer(
		opts.account,
		daemonProbe.hello,
		intake.facts.resolved !== null,
		timeouts
	);

	const daemon: DaemonFacts = {
		...daemonProbe.daemon,
		// uptime 的唯一事实源是 runtime.status（daemon 自己算的）；状态读不到就保持"未观测"。
		uptimeMs: client.status === null ? null : client.status.uptimeMs,
	};
	const identity = intake.facts.resolved;
	// 本次 me 探针会写 daemon 会话账本（lastAuth / me 缓存）⇒ 两个读账本的层都要标注来源。
	const probe: ProbeFact = {
		ran: client.attempted,
		ok: client.attempted && client.upstream.error === null,
		...(client.upstream.error?.code === undefined ? {} : { code: client.upstream.error.code }),
	};
	const account: AccountFacts = {
		identity:
			identity === null
				? null
				: {
						name: identity.name,
						server: identity.server,
						login: identity.login,
						selection: identity.selection,
						credentialKind: identity.credentialKind,
					},
		sessions: client.sessions,
		statusError: client.statusError,
		probe,
		meError: client.upstream.error,
		now: opts.now(),
	};
	const runtime: RuntimeFacts = {
		sessions: client.sessions,
		statusError: client.statusError,
		daemonConnections: client.status === null ? null : client.status.connections,
		daemonActiveRequests: client.status === null ? null : client.status.activeRequests,
		probe,
	};

	return {
		generatedAt: new Date(opts.now()).toISOString(),
		accountName: accountNameOf(intake, env),
		server: identity?.server ?? "",
		configPath: intake.facts.configPath,
		startedByDoctor: daemonProbe.daemon.startedByDoctor,
		secrets: intake.secrets,
		notes: notesFor(
			daemonProbe.daemon.startedByDoctor,
			daemonProbe.hello !== null,
			client.observation?.evictedOverflowed === true
		),
		surface: {
			version: packageVersion(),
			modulePath: loadedModulePath(),
			toolNames: opts.toolNames,
		},
		config: intake.facts,
		daemon,
		account,
		runtime,
		protocol: { observation: client.observation },
		upstream: client.upstream,
		lease: client.lease,
		sessions: client.sessions,
	};
}
