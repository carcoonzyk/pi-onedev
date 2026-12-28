/**
 * OneDev 构建日志二进制帧编解码（pi-onedev#265）。
 *
 * Wire format (BuildLogStreamResource#downloadLog):
 *   [int32 big-endian length][payload]
 *   length < 0 : build status name (|length| UTF-8 bytes)
 *   length > 0 : one JSON JobLogEntryEx
 *   length = 0 : keepalive
 *
 * wait 只需要 status 帧：`LogFrameDecoder` 增量前进，正长度日志条目的 payload 字节直接
 * 跳过（不分配、不解析、不回传），因此 verbose 构建的 >8MiB 日志不会撞上 UDS 8MiB 二进制
 * 上限，也不会把日志正文读进内存；见到停止状态立即返回并取消正文流。
 */
import { type ChunkReader, type TransportResponse, readerOf } from "./transport.js";

const HEADER_BYTES = 4;
/** status 名上限（OneDev Build.Status 枚举很短；防御畸形负长度造成的大分配）。 */
const MAX_STATUS_BYTES = 128;

/** Parsed build log stream: final/initial status plus plain-text log lines. */
export interface ParsedBuildLog {
	/** Last status frame seen in the stream (e.g. "SUCCESSFUL"), if any. */
	status?: string;
	/** One entry per JobLogEntryEx frame; styled message segments joined per line. */
	lines: string[];
}

interface LogFrameVisitor {
	/** status 帧（负长度）；返回 true 表示停止解析。 */
	onStatus?(status: string): boolean | undefined;
	/** 日志条目帧（正长度）；仅全量解析时提供（wait 不提供 ⇒ 字节直接跳过）。 */
	onEntry?(payload: Uint8Array): void;
}

type Phase = "header" | "status" | "entry" | "skip";

function concatChunks(chunks: Uint8Array[], expected: number): Uint8Array {
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const total = expected > 0 ? expected : chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/**
 * 增量帧解码器：单次 `push` 可携带任意切分的字节块（帧头/状态/条目都可跨 chunk）。
 * 不完整尾帧在流结束时自然丢弃（与旧全量解析器的容错口径一致）。
 */
class LogFrameDecoder {
	private readonly header = new Uint8Array(HEADER_BYTES);
	private readonly view = new DataView(this.header.buffer);
	private headerFill = 0;
	private phase: Phase = "header";
	private remaining = 0;
	private statusExpected = 0;
	private statusChunks: Uint8Array[] = [];
	private entryChunks: Uint8Array[] = [];
	private stopped = false;

	constructor(private readonly visitor: LogFrameVisitor) {}

	/** 喂一段字节；返回 true 表示 visitor 要求停止（后续字节忽略）。 */
	push(chunk: Uint8Array): boolean {
		let offset = 0;
		while (offset < chunk.byteLength && !this.stopped) {
			if (this.phase === "header") {
				const take = Math.min(HEADER_BYTES - this.headerFill, chunk.byteLength - offset);
				this.header.set(chunk.subarray(offset, offset + take), this.headerFill);
				this.headerFill += take;
				offset += take;
				if (this.headerFill < HEADER_BYTES) break;
				this.headerFill = 0;
				const len = this.view.getInt32(0, false);
				if (len === 0) continue;
				if (len < 0) {
					const size = -len;
					if (size > MAX_STATUS_BYTES) {
						this.phase = "skip";
						this.remaining = size;
					} else {
						this.phase = "status";
						this.statusExpected = size;
						this.remaining = size;
						this.statusChunks = [];
					}
					continue;
				}
				if (this.visitor.onEntry === undefined) {
					this.phase = "skip";
					this.remaining = len;
				} else {
					this.phase = "entry";
					this.remaining = len;
					this.entryChunks = [];
				}
				continue;
			}
			if (this.phase === "status") {
				const take = Math.min(this.remaining, chunk.byteLength - offset);
				this.statusChunks.push(chunk.subarray(offset, offset + take));
				this.remaining -= take;
				offset += take;
				if (this.remaining > 0) break;
				const status = new TextDecoder("utf-8", { fatal: false }).decode(
					concatChunks(this.statusChunks, this.statusExpected)
				);
				this.resetFrame();
				if (this.visitor.onStatus?.(status) === true) {
					this.stopped = true;
					return true;
				}
				continue;
			}
			if (this.phase === "entry") {
				const take = Math.min(this.remaining, chunk.byteLength - offset);
				this.entryChunks.push(chunk.subarray(offset, offset + take));
				this.remaining -= take;
				offset += take;
				if (this.remaining > 0) break;
				const payload = concatChunks(this.entryChunks, 0);
				this.resetFrame();
				this.visitor.onEntry?.(payload);
				continue;
			}
			const take = Math.min(this.remaining, chunk.byteLength - offset);
			this.remaining -= take;
			offset += take;
			if (this.remaining === 0) this.phase = "header";
		}
		return this.stopped;
	}

	private resetFrame(): void {
		this.phase = "header";
		this.remaining = 0;
		this.statusExpected = 0;
		this.statusChunks = [];
		this.entryChunks = [];
	}
}

/**
 * Decode the `/streaming/build-logs/{id}` binary framing into text.
 * Defensive against truncation (partial frames are dropped) and absurd
 * lengths (a frame claiming more bytes than remain ends parsing).
 */
export function parseBuildLogStream(buf: ArrayBuffer): ParsedBuildLog {
	const out: ParsedBuildLog = { lines: [] };
	const decoder = new TextDecoder("utf-8", { fatal: false });
	const frames = new LogFrameDecoder({
		onStatus(status) {
			out.status = status;
			return undefined;
		},
		onEntry(payload) {
			try {
				const entry = JSON.parse(decoder.decode(payload)) as {
					messages?: { text?: string }[];
				};
				out.lines.push((entry.messages ?? []).map((m) => m.text ?? "").join(""));
			} catch {
				// Non-JSON payload frame: skip rather than fail the whole log.
			}
		},
	});
	frames.push(new Uint8Array(buf));
	return out;
}

export interface StatusFramesResult {
	/** 流中见到的最后一个 status 帧（可能在停止/断流时仍是非终态）。 */
	status?: string;
}

/**
 * 只读 status 帧（pi-onedev#254/#265）：增量跳过正长度日志条目，遇到 `stopStatuses`
 * 中的一个立即取消正文并返回；流自然结束/断帧则返回最后见到的 status（可能缺席）。
 */
export async function readStatusFrames(
	res: TransportResponse,
	stopStatuses: readonly string[]
): Promise<StatusFramesResult> {
	const stop = new Set(stopStatuses);
	let status: string | undefined;
	const decoder = new LogFrameDecoder({
		onStatus(name) {
			status = name;
			return stop.has(name);
		},
	});
	const reader: ChunkReader | null = readerOf(res);
	if (reader === null) {
		decoder.push(new Uint8Array(await res.arrayBuffer()));
		return status === undefined ? {} : { status };
	}
	let stopped = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined || value.byteLength === 0) continue;
			if (decoder.push(value)) {
				stopped = true;
				break;
			}
		}
	} finally {
		if (stopped) {
			// 见终态即返回：显式取消正文流，释放上游连接（不读完剩余日志条目）。
			await reader.cancel(new Error("status frame observed")).catch(() => {
				// 取消失败不改变已观察到的 status 事实（连接由传输层回收）。
			});
		}
	}
	return status === undefined ? {} : { status };
}
