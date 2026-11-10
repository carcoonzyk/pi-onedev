/**
 * 显式 base64 二进制字段（pi-onedev#172）：客户端与服务端**共用**同一对编解码入口，
 * 于是"两侧都拒超限"不是两份判据，而是同一份判据在两个进程各执行一次。
 *
 * 判据顺序是刻意的：先**算长度**再解码。base64 的长度足够推出解码后的字节数，所以
 * 8 MiB 上限在分配内存之前就已判定 —— 不会因为一个 1 GiB 的字符串把进程打死。
 */
import { protocolError } from "./errors.js";
import type { ProtocolLimits } from "./limits.js";

/** 严格 base64（Buffer.from 会静默丢弃非法字符，必须自己判）。 */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodedLength(text: string): number {
	const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
	return (text.length / 4) * 3 - padding;
}

export function encodeBase64Binary(bytes: Uint8Array, limits: ProtocolLimits): string {
	if (bytes.byteLength > limits.maxBinaryBytes)
		throw protocolError(
			"PROTOCOL_VIOLATION",
			`binary payload exceeds ${limits.maxBinaryBytes}-byte limit (${bytes.byteLength} bytes)`
		);
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function decodeBase64Binary(text: string, limits: ProtocolLimits): Uint8Array {
	if (typeof text !== "string" || text.length % 4 !== 0 || !BASE64_RE.test(text))
		throw protocolError("PROTOCOL_VIOLATION", "binary payload is not valid base64");
	const expected = decodedLength(text);
	if (expected > limits.maxBinaryBytes)
		throw protocolError(
			"PROTOCOL_VIOLATION",
			`decoded binary payload exceeds ${limits.maxBinaryBytes}-byte limit (${expected} bytes)`
		);
	const buffer = Buffer.from(text, "base64");
	if (buffer.length !== expected)
		throw protocolError("PROTOCOL_VIOLATION", "binary payload length mismatch");
	return new Uint8Array(buffer);
}
