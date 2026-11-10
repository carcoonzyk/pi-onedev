/**
 * JSONL framing（pi-onedev#172）：一行一个 JSON 对象，边读边判、超限即断。
 *
 * 🔴 缓冲界的唯一来源是 `maxBytes`（默认 MAX_BINARY_FRAME_BYTES）。读取器在**把字节放进
 * 待拼接数组之前**就比较大小：一段会越界的 chunk 根本不会被留存，因此最坏情况下的常驻
 * 缓冲就是 maxBytes 本身，不存在"先收 200 MiB 再判断"的形态。
 *
 * 解码后再由 assertFrameSize 按帧种类收紧：普通帧 1 MiB；携带 base64 二进制的帧才允许
 * 走到硬上限（base64 有 4/3 膨胀税，两档限额不是自相矛盾，见 limits.ts）。
 */
import type { OneDevError } from "../runtime/error.js";
import { protocolError } from "./errors.js";
import { MAX_BINARY_FRAME_BYTES, type ProtocolLimits, defaultLimits } from "./limits.js";

const NEWLINE = 0x0a;

export interface FrameDecoderOptions {
	/** 单行硬上限（默认 MAX_BINARY_FRAME_BYTES）：读取器只认这一个缓冲界。 */
	maxBytes?: number;
}

function oversized(bytes: number, maxBytes: number): OneDevError {
	return protocolError(
		"PROTOCOL_VIOLATION",
		`frame exceeds ${maxBytes}-byte line limit (saw ${bytes} bytes; buffer cut before reading more)`
	);
}

export class FrameDecoder {
	private readonly maxBytes: number;
	private pending: Buffer[] = [];
	private pendingSize = 0;

	constructor(options: FrameDecoderOptions = {}) {
		this.maxBytes = options.maxBytes ?? MAX_BINARY_FRAME_BYTES;
	}

	/** 当前待拼接字节数（观测用：证明超限前缓冲从未越界）。 */
	get pendingBytes(): number {
		return this.pendingSize;
	}

	/** 喂入一段字节，返回其中**完整**的帧行（不含 \n）。不完整尾巴留在内部。 */
	push(chunk: Buffer): string[] {
		const out: string[] = [];
		let start = 0;
		for (let i = 0; i < chunk.length; i += 1) {
			if (chunk[i] !== NEWLINE) continue;
			const slice = chunk.subarray(start, i);
			const total = this.pendingSize + slice.length;
			if (total > this.maxBytes) throw oversized(total, this.maxBytes);
			const line =
				this.pending.length === 0
					? slice.toString("utf8")
					: Buffer.concat([...this.pending, slice], total).toString("utf8");
			this.pending = [];
			this.pendingSize = 0;
			if (line.trim().length > 0) out.push(line);
			start = i + 1;
		}
		const rest = chunk.subarray(start);
		if (rest.length > 0) {
			if (this.pendingSize + rest.length > this.maxBytes)
				throw oversized(this.pendingSize + rest.length, this.maxBytes);
			this.pending.push(rest);
			this.pendingSize += rest.length;
		}
		return out;
	}
}

/** 编码一帧（含结尾换行）。超限在**发送前**拒绝，不做静默截断。 */
export function encodeFrame(value: unknown, maxBytes = MAX_BINARY_FRAME_BYTES): Buffer {
	const text = JSON.stringify(value);
	if (typeof text !== "string")
		throw protocolError("PROTOCOL_VIOLATION", "outbound frame is not JSON-serializable");
	const buffer = Buffer.from(`${text}\n`, "utf8");
	if (buffer.length > maxBytes)
		throw protocolError("PROTOCOL_VIOLATION", `outbound frame exceeds ${maxBytes}-byte line limit`);
	return buffer;
}

/** 解析一行 JSON 帧。非法 JSON / 非对象一律 PROTOCOL_VIOLATION（且**不回显**原文）。 */
export function decodeFrameLine(line: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw protocolError("PROTOCOL_VIOLATION", "frame is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw protocolError("PROTOCOL_VIOLATION", "frame must be a JSON object");
	return parsed as Record<string, unknown>;
}

function carriesBase64(node: unknown): boolean {
	if (typeof node !== "object" || node === null || Array.isArray(node)) return false;
	const record = node as Record<string, unknown>;
	return typeof record.bodyBase64 === "string" || typeof record.binaryBase64 === "string";
}

/** 该帧是否携带 base64 二进制（决定适用 1 MiB 还是 12 MiB 单行上限）。 */
function isBinaryFrame(frame: Record<string, unknown>): boolean {
	return carriesBase64(frame.payload) || carriesBase64(frame.result);
}

/** 解码后的第二道收紧：普通帧 1 MiB，二进制帧走硬上限。 */
export function assertFrameSize(
	line: string,
	frame: Record<string, unknown>,
	limits: ProtocolLimits = defaultLimits()
): void {
	const bytes = Buffer.byteLength(line, "utf8");
	if (bytes > limits.maxBinaryFrameBytes) throw oversized(bytes, limits.maxBinaryFrameBytes);
	if (isBinaryFrame(frame)) return;
	if (bytes > limits.maxTextFrameBytes)
		throw protocolError(
			"PROTOCOL_VIOLATION",
			`text frame exceeds ${limits.maxTextFrameBytes}-byte line limit (saw ${bytes} bytes)`
		);
}
