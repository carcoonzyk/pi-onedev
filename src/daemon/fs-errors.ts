/**
 * daemon 本地文件系统的两个共用小件（pi-onedev#173）。
 *
 * 为什么单独一层：paths / socket-file / lock 三个模块都要回答同一件事——"这个 errno 是什么，
 * 以及它该不该变成一个 DAEMON_SOCKET_INSECURE 结构化失败"。判据只有一份，不写三份 switch。
 */
import type { Stats } from "node:fs";
import { OneDevError } from "../runtime/error.js";
import { socketInsecureCause } from "../runtime/failure.js";

/** Node 的 SystemError.code（非字符串/缺失一律空串，绝不返回 undefined 参与比较）。 */
export function errnoCode(err: unknown): string {
	if (typeof err === "object" && err !== null) {
		const code = (err as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return "";
}

/**
 * `lstat` 结果的人类可读类型（**唯一**判据）。
 *
 * 为什么单独一件而不是在两个模块里各写一份（轮 2 / P2-3）：`paths.ts` 与
 * `socket-file.ts` 都要把"这里其实是个 symlink / 普通文件 / 目录"写进结构化错误，
 * 文案必须一致——两副本一旦分叉，用户在两个阶段看到两种对同一种东西的称呼。
 */
export function describeFileType(st: Stats): string {
	if (st.isSymbolicLink()) return "a symbolic link";
	if (st.isDirectory()) return "a directory";
	if (st.isFile()) return "a regular file";
	if (st.isSocket()) return "a socket";
	return "an unsupported file type";
}

export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return typeof err === "string" ? err : String(err);
}

/**
 * 本地安全前置失败的**唯一**构造点（决议 #166 §2：EACCES / 路径类型异常 / 所有权不明）。
 * zero-network ⇒ attempts 0；调用方必须在抛出前**没有** unlink / chmod 别人的东西。
 */
export function insecureError(message: string): OneDevError {
	return new OneDevError(message, undefined, false, { cause: socketInsecureCause(message) });
}

/** 当前进程 uid（无 getuid 的平台退回 0；daemon 只在 unix 上跑，这是类型层面的兜底）。 */
export function currentUid(explicit?: number): number {
	if (explicit !== undefined) return explicit;
	return typeof process.getuid === "function" ? process.getuid() : 0;
}
