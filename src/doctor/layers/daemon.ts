/**
 * 第 3 层：UDS 与 daemon（pi-onedev#176；决议 #166 §2 / #170 §2）。
 *
 * 三条硬口径：
 *  - **无 socket 不是故障**（`probe.absent`）；无法启动、握手失败、major 不兼容才是故障；
 *  - **未运行时允许标准 JIT 体检**，但必须**显著标注"由 doctor 启动"**；
 *  - **已在运行 ⇒ 只读**：doctor 只做 hello 与状态查询，不删 socket、不改权限、不续租。
 */
import type { HelloAck } from "../../protocol/messages.js";
import type { RawItem } from "../types.js";

export interface DaemonFacts {
	runtimeDir: string;
	dir: {
		mode: number;
		isDirectory: boolean;
		isSymlink: boolean;
		uidMatches: boolean;
	} | null;
	socketPath: string;
	socket: {
		mode: number;
		isSocket: boolean;
		isSymlink: boolean;
	} | null;
	/** JIT 之前 socket 文件是否已存在（陈旧 socket 的判据之一）。 */
	socketExistedBefore: boolean;
	probe: { status: "ready" | "absent" | "incompatible" | "insecure"; detail?: string };
	startedByDoctor: boolean;
	ensureError: { code: string | undefined; message: string } | null;
	hello: HelloAck | null;
	uptimeMs: number | null;
}

function modeOf(mode: number): string {
	return `0o${(mode & 0o777).toString(8)}`;
}

export function daemonItems(facts: DaemonFacts): RawItem[] {
	let dir: RawItem;
	if (facts.dir === null) {
		dir = {
			id: "daemon.dir",
			status: "FAIL",
			detail: `运行时目录不可读：${facts.runtimeDir}`,
			hint: "检查目录是否存在、是否属于当前用户（daemon 会以 0700 建立并校验 owner）",
		};
	} else if (facts.dir.isSymlink || !facts.dir.isDirectory) {
		dir = {
			id: "daemon.dir",
			status: "FAIL",
			detail: `运行时目录不是普通目录（symlink=${String(facts.dir.isSymlink)}）：${facts.runtimeDir}`,
			hint: "删掉该链接并让 daemon 重建（doctor 不会替你删/改）",
		};
	} else if (!facts.dir.uidMatches) {
		dir = {
			id: "daemon.dir",
			status: "FAIL",
			detail: `运行时目录 owner 不是当前用户：${facts.runtimeDir}`,
			hint: "换一个属于本用户的 XDG_RUNTIME_DIR（daemon 拒绝他人目录）",
		};
	} else if ((facts.dir.mode & 0o777) !== 0o700) {
		dir = {
			id: "daemon.dir",
			status: "FAIL",
			detail: `运行时目录权限 ${modeOf(facts.dir.mode)}（应为 0700）：${facts.runtimeDir}`,
			hint: `chmod 700 ${facts.runtimeDir}`,
		};
	} else {
		dir = {
			id: "daemon.dir",
			status: "PASS",
			detail: `${facts.runtimeDir}（0700，owner=当前用户）`,
			hint: "",
		};
	}

	let socket: RawItem;
	const socketFacts = facts.socket;
	if (socketFacts === null) {
		socket = {
			id: "daemon.socket",
			status: "PASS",
			detail: `无 socket 文件（${facts.socketPath}）：daemon 未运行，按决议 #166 这不是故障`,
			hint: "",
		};
	} else if (socketFacts.isSymlink || !socketFacts.isSocket) {
		socket = {
			id: "daemon.socket",
			status: "FAIL",
			detail: `socket 路径类型异常（symlink=${String(socketFacts.isSymlink)}, socket=${String(socketFacts.isSocket)}）：${facts.socketPath}`,
			hint: "拒用该路径；doctor 不删 socket（陈旧 socket 只由持锁 daemon 回收）",
		};
	} else if ((socketFacts.mode & 0o777) !== 0o600) {
		socket = {
			id: "daemon.socket",
			status: "FAIL",
			detail: `socket 权限 ${modeOf(socketFacts.mode)}（应为 0600）：${facts.socketPath}`,
			hint: "重启 daemon 让它按 0600 重建 socket（doctor 不改权限）",
		};
	} else {
		socket = {
			id: "daemon.socket",
			status: "PASS",
			detail: `${facts.socketPath}（0600，socket${facts.socketExistedBefore ? "" : "，本次 JIT 新建"}）`,
			hint: "",
		};
	}

	let hello: RawItem;
	if (facts.probe.status === "insecure") {
		hello = {
			id: "daemon.hello",
			status: "FAIL",
			detail: `本地安全前置失败：${facts.probe.detail ?? "DAEMON_SOCKET_INSECURE"}`,
			hint: "按病因修权限/owner（doctor 不 unlink、不另起运行时）",
		};
	} else if (facts.probe.status === "incompatible") {
		hello = {
			id: "daemon.hello",
			status: "FAIL",
			detail: "协议 major 不兼容：daemon 与客户端拒绝通信（无静默降级）",
			hint: "受控重载：停掉旧 daemon（SIGTERM）后重试；doctor 不会强杀或自动替换",
		};
	} else if (facts.ensureError !== null) {
		hello = {
			id: "daemon.hello",
			status: "FAIL",
			detail: `JIT 启动失败 · 病因 ${facts.ensureError.code ?? "<无结构化病因码>"}：${facts.ensureError.message}`,
			hint: "先修本地环境（入口是否存在/权限/协议）；doctor 不会无限重启",
		};
	} else if (facts.hello === null) {
		hello = {
			id: "daemon.hello",
			status: "FAIL",
			detail: `未能完成 hello 握手（probe=${facts.probe.status}）`,
			hint: "daemon 不在监听或帧层损坏；查 daemon 日志（PI_ONEDEV_DAEMON_LOG）",
		};
	} else {
		const reach = facts.hello;
		const uptime =
			facts.uptimeMs === null ? "uptime=未知" : `uptime=${(facts.uptimeMs / 1000).toFixed(1)}s`;
		const stale =
			facts.socketExistedBefore && facts.probe.status !== "ready" && facts.startedByDoctor;
		const base = `protocol ${String(reach.protocolMajor)}.${String(reach.protocolMinor)} · instance=${reach.instanceId} · serverVersion=${reach.serverVersion} · ${uptime}`;
		hello = facts.startedByDoctor
			? {
					id: "daemon.hello",
					status: stale ? "WARN" : "PASS",
					detail: stale
						? `${base} · 检测到陈旧 socket（无监听者），已由 **doctor 的标准 JIT 路径**回收并接管`
						: `${base} · daemon 原本未运行，本次由 **doctor 的标准 JIT 路径**启动`,
					hint: stale
						? "陈旧 socket 属上一次 daemon 的残留；本次已按决议 #166 由持锁 daemon 回收（doctor 自己没有 unlink）"
						: "",
				}
			: {
					id: "daemon.hello",
					status: "PASS",
					detail: `${base} · daemon 已在运行（只读握手与状态查询，未续租）`,
					hint: "",
				};
	}
	return [dir, socket, hello];
}
