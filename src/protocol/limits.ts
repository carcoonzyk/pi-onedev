/**
 * UDS 协议版本与限额（pi-onedev#172）。
 *
 * 三级限额，各有理由，不是同一个数字的别名：
 *  - MAX_TEXT_FRAME_BYTES   普通 JSONL 帧（控制/业务数据）单行上限 = 1 MiB；
 *  - MAX_BINARY_BYTES       base64 **解码后**的二进制字节上限 = 8 MiB（附件/构建日志）；
 *  - MAX_BINARY_FRAME_BYTES 携带二进制帧的单行硬上限 = 12 MiB。
 *
 * 🔴 为什么二进制帧要单独一档：base64 有 4/3 膨胀税，若把 8 MiB 解码后数据塞进 1 MiB
 * 单行，限额就自相矛盾（永远发不出去）。硬上限取 12 MiB = ceil(8 MiB * 4/3) + 少量 JSON
 * 开销，于是：解码上限是**内容**的界，硬上限是**读取器缓冲**的界。
 *
 * 🔴 读取器（FrameDecoder）只认硬上限这一个数：它在**边读边判**，一旦 pendingBytes
 * 越过硬上限立即抛 PROTOCOL_VIOLATION，绝不先无界缓冲再判断。解码后再由
 * assertFrameSize 按帧种类收紧（普通帧 1 MiB）。
 */
export const PROTOCOL_MAJOR = 1;
/**
 * 协议次版本（pi-onedev#192：`download` op + `download.attachment` 能力）。
 *
 * minor 的语义是**向后兼容的扩展**：老 daemon 收到未知 op 会回 PROTOCOL_VIOLATION，
 * 新客户端因此必须按 `SessionDescription.capabilities` 判断（不是按版本号猜），
 * 于是升 minor 不会让老 daemon 被拒绝握手 —— 只会让新能力被点名缺失。
 * 0 → 1：新增 `download` op（站点文件落盘，64 MiB 通道）。
 * 1 → 2：`request` 新增能力门控的 `statusStream` 字段（pi-onedev#265；只回 status 帧）。
 */
export const PROTOCOL_MINOR = 2;

export const MAX_TEXT_FRAME_BYTES = 1024 * 1024;
export const MAX_BINARY_BYTES = 8 * 1024 * 1024;
export const MAX_BINARY_FRAME_BYTES = 12 * 1024 * 1024;

export interface ProtocolLimits {
	/** 普通（非二进制）JSONL 帧的单行字节上限。 */
	maxTextFrameBytes: number;
	/** 读取器的单行硬上限（必须 >= 二进制帧的最大 base64 长度）。 */
	maxBinaryFrameBytes: number;
	/** base64 解码后的字节上限。 */
	maxBinaryBytes: number;
}

export function defaultLimits(): ProtocolLimits {
	return {
		maxTextFrameBytes: MAX_TEXT_FRAME_BYTES,
		maxBinaryFrameBytes: MAX_BINARY_FRAME_BYTES,
		maxBinaryBytes: MAX_BINARY_BYTES,
	};
}
