/**
 * socket 文件的三件事（pi-onedev#173；决议 #166 §2/§4）：
 *
 *  1. `prepareSocketFile`：**只有持锁 daemon** 在 bind 前调用。已存在的 symlink / 普通文件 /
 *     目录一律结构化失败（不 unlink 别人的东西）；只有真正的 socket（=上次 daemon 的遗留）才回收。
 *  2. `enforceSocketFileSecurity`：bind 之后显式 chmod 0600 并返回 owner+inode 身份。
 *  3. `removeSocketFileIfOwned`：退出时按 **dev+ino** 校验——路径若已被继任者重建（新 inode），
 *     绝不删除（这是"防误删继任者"的机械判据，不靠时间窗口猜）。
 */
import { type Stats, chmodSync, lstatSync, unlinkSync } from "node:fs";
import { currentUid, errnoCode, errorMessage, insecureError } from "./fs-errors.js";

export interface SocketIdentity {
	dev: number;
	ino: number;
}

export interface SocketSecurity {
	mode: number;
	uid: number;
	identity: SocketIdentity;
}

function describeType(st: Stats): string {
	if (st.isSymbolicLink()) return "a symbolic link";
	if (st.isDirectory()) return "a directory";
	if (st.isFile()) return "a regular file";
	if (st.isSocket()) return "a socket";
	return "an unsupported file type";
}

/** 回收陈旧 socket（仅持锁 daemon）：返回是否真的替换了一个遗留 socket。 */
export function prepareSocketFile(socketPath: string): { replaced: boolean } {
	let existing: Stats;
	try {
		existing = lstatSync(socketPath);
	} catch (err) {
		if (errnoCode(err) === "ENOENT") return { replaced: false };
		throw insecureError(`cannot inspect daemon socket ${socketPath}: ${errorMessage(err)}`);
	}
	// 🔴 lstat 判类型（不跟随 symlink）：把链接当 socket 回收会删掉**链接**而不是目标，
	// 更糟的是把"用户误配的路径"当成自己的遗留物。
	if (existing.isSymbolicLink())
		throw insecureError(
			`refusing to use daemon socket ${socketPath}: it is a symbolic link (expected a socket owned by this user)`
		);
	if (!existing.isSocket())
		throw insecureError(
			`refusing to use ${socketPath}: expected a unix socket left by a previous daemon, found ${describeType(existing)}`
		);
	try {
		unlinkSync(socketPath);
	} catch (err) {
		if (errnoCode(err) !== "ENOENT")
			throw insecureError(`cannot reclaim stale daemon socket ${socketPath}: ${errorMessage(err)}`);
	}
	return { replaced: true };
}

/** bind 之后：校验类型/owner，显式 chmod 0600，回读真实 mode 与 inode 身份。 */
export function enforceSocketFileSecurity(socketPath: string, expectUid?: number): SocketSecurity {
	const uid = currentUid(expectUid);
	let st: Stats;
	try {
		st = lstatSync(socketPath);
	} catch (err) {
		throw insecureError(
			`cannot inspect freshly bound daemon socket ${socketPath}: ${errorMessage(err)}`
		);
	}
	if (st.isSymbolicLink() || !st.isSocket())
		throw insecureError(
			`refusing to serve on ${socketPath}: it is ${describeType(st)}, not a socket`
		);
	if (st.uid !== uid)
		throw insecureError(
			`refusing to serve on ${socketPath}: owner uid ${String(st.uid)} is not this process (uid ${String(uid)})`
		);
	if ((st.mode & 0o777) !== 0o600) {
		try {
			chmodSync(socketPath, 0o600);
		} catch (err) {
			throw insecureError(`cannot chmod daemon socket ${socketPath} to 0600: ${errorMessage(err)}`);
		}
	}
	const after = lstatSync(socketPath);
	return {
		mode: after.mode & 0o777,
		uid: after.uid,
		identity: { dev: after.dev, ino: after.ino },
	};
}

/** 收尾删除：只有"还是我当初 bind 的那个 inode"才删。 */
export function removeSocketFileIfOwned(
	socketPath: string,
	identity: SocketIdentity
): { removed: boolean; reason?: string } {
	let st: Stats;
	try {
		st = lstatSync(socketPath);
	} catch (err) {
		if (errnoCode(err) === "ENOENT") return { removed: false, reason: "absent" };
		return { removed: false, reason: `inspect-failed:${errorMessage(err).slice(0, 80)}` };
	}
	if (!st.isSocket()) return { removed: false, reason: "replaced-by-non-socket" };
	if (st.dev !== identity.dev || st.ino !== identity.ino)
		return { removed: false, reason: "replaced-by-successor" };
	try {
		unlinkSync(socketPath);
	} catch (err) {
		return { removed: false, reason: `unlink-failed:${errorMessage(err).slice(0, 80)}` };
	}
	return { removed: true };
}
