/**
 * daemon 探针（pi-onedev#173）：`hello` 是唯一的就绪/兼容性判据。
 *
 * 为什么不用"能 connect 就算就绪"：socket 文件在 daemon 崩溃后仍然存在（陈旧 socket），
 * connect 会成功或 ECONNREFUSED，两种都不能证明"有一个说完协议的 daemon 在"。hello 的
 * ack 同时给出 instanceId / serverVersion / protocolMajor —— 正是 ensureDaemon 需要的三件事。
 *
 * 不抛异常地表达"没起来"：`absent` 是正常状态（JIT 的触发条件），不是错误。
 */
import { readFileSync } from "node:fs";
import * as net from "node:net";
import { errorFromWire, protocolError } from "../protocol/errors.js";
import { encodeFrame } from "../protocol/frame.js";
import { PROTOCOL_MAJOR, PROTOCOL_MINOR, defaultLimits } from "../protocol/limits.js";
import type { HelloAck } from "../protocol/messages.js";
import { validateResponseFrame } from "../protocol/validate.js";
import type { OneDevError } from "../runtime/error.js";
import { insecureError } from "./fs-errors.js";

export type ProbeOutcome =
	| { status: "ready"; ack: HelloAck }
	| { status: "absent"; detail: string }
	/** `ack` 为 null = 对端在 hello 阶段就拒绝了（升级的真实形态：老 daemon 拒收新 major 的帧）。 */
	| { status: "incompatible"; ack: HelloAck | null }
	| { status: "insecure"; error: OneDevError };

/** daemon 写出的非秘密状态旁文件（doctor/受控重载的判据来源）。 */
export interface DaemonStateFile {
	instanceId: string;
	pid: number;
	socketPath: string;
	protocolMajor: number;
	protocolMinor: number;
	serverVersion: string;
	startedAt: string;
	phase: string;
	connections: number;
	activeRequests: number;
	updatedAt: string;
}

function errnoCode(err: unknown): string {
	if (typeof err === "object" && err !== null) {
		const code = (err as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return "";
}

function readFirstLine(socket: net.Socket, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffer = "";
		const timer = setTimeout(
			() => done(new Error("probe timed out waiting for hello-ack")),
			timeoutMs
		);
		const done = (err: Error | null, line?: string): void => {
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("error", onError);
			socket.off("close", onClose);
			if (err) reject(err);
			else resolve(line ?? "");
		};
		const onData = (chunk: Buffer): void => {
			buffer += chunk.toString("utf8");
			const nl = buffer.indexOf("\n");
			if (nl >= 0) done(null, buffer.slice(0, nl));
			else if (buffer.length > defaultLimits().maxTextFrameBytes)
				done(new Error("probe response exceeded the text frame limit"));
		};
		const onError = (err: Error): void => done(err);
		const onClose = (): void => done(new Error("probe connection closed before hello-ack"));
		socket.on("data", onData);
		socket.on("error", onError);
		socket.on("close", onClose);
	});
}

/** 连一次、说一次 hello，然后立刻断开（不持有连接 ⇒ 不续租）。 */
export async function probeDaemon(socketPath: string, timeoutMs = 1500): Promise<ProbeOutcome> {
	const socket = net.connect(socketPath);
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("connect timed out")), timeoutMs);
			socket.once("connect", () => {
				clearTimeout(timer);
				resolve();
			});
			socket.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
	} catch (err) {
		socket.destroy();
		const code = errnoCode(err);
		if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTDIR")
			return { status: "absent", detail: code };
		if (code === "EACCES" || code === "EPERM")
			return {
				status: "insecure",
				error: insecureError(`cannot connect to daemon socket ${socketPath}: ${code}`),
			};
		return { status: "absent", detail: `${code || "connect-failed"}:${(err as Error).message}` };
	}
	try {
		const frame = encodeFrame({
			protocol: { major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR },
			id: "w3-probe-hello",
			op: "hello",
			payload: { clientVersion: "w3-probe" },
		});
		socket.write(frame);
		const line = await readFirstLine(socket, timeoutMs);
		const parsed = JSON.parse(line) as unknown;
		const response = validateResponseFrame(parsed);
		if (!response.ok) {
			const err = errorFromWire(response.error);
			if (err.cause?.code === "DAEMON_INCOMPATIBLE") return { status: "incompatible", ack: null };
			return { status: "absent", detail: err.message.slice(0, 120) };
		}
		const ack = response.result as HelloAck;
		if (typeof ack?.protocolMajor !== "number" || typeof ack.instanceId !== "string")
			return { status: "absent", detail: "malformed hello-ack" };
		if (ack.protocolMajor !== PROTOCOL_MAJOR) return { status: "incompatible", ack };
		return { status: "ready", ack };
	} catch (err) {
		if (err instanceof Error && err.name === "OneDevError") throw err;
		return { status: "absent", detail: (err as Error).message.slice(0, 120) };
	} finally {
		socket.destroy();
	}
}

/** 读状态旁文件（不存在/损坏 ⇒ null；调用方必须 fail-closed，不猜）。 */
export function readDaemonState(statePath: string): DaemonStateFile | null {
	let text: string;
	try {
		text = readFileSync(statePath, "utf8");
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const rec = parsed as Record<string, unknown>;
	if (typeof rec.instanceId !== "string" || rec.instanceId.length === 0) return null;
	if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid)) return null;
	if (typeof rec.connections !== "number" || typeof rec.activeRequests !== "number") return null;
	if (typeof rec.protocolMajor !== "number") return null;
	return {
		instanceId: rec.instanceId,
		pid: rec.pid,
		socketPath: typeof rec.socketPath === "string" ? rec.socketPath : "",
		protocolMajor: rec.protocolMajor,
		protocolMinor: typeof rec.protocolMinor === "number" ? rec.protocolMinor : 0,
		serverVersion: typeof rec.serverVersion === "string" ? rec.serverVersion : "",
		startedAt: typeof rec.startedAt === "string" ? rec.startedAt : "",
		phase: typeof rec.phase === "string" ? rec.phase : "",
		connections: rec.connections,
		activeRequests: rec.activeRequests,
		updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
	};
}

export interface PeerDescription {
	instanceId: string;
	protocolMajor: number;
}

export function incompatibleError(peer: PeerDescription, detail?: string): OneDevError {
	return protocolError(
		"DAEMON_INCOMPATIBLE",
		`daemon instance ${peer.instanceId.length > 0 ? peer.instanceId : "<unknown>"} speaks protocol major ${String(peer.protocolMajor)}, this client speaks ${String(PROTOCOL_MAJOR)}; refusing to continue (no silent downgrade, no Direct fallback)${detail === undefined ? "" : ` (${detail})`}`,
		{
			hint: "受控重载：停掉旧 daemon（SIGTERM）后重试；或用 replaceIncompatible 仅在 daemon 完全空闲时替换",
		}
	);
}
