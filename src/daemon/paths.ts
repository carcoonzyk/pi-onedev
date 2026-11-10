/**
 * daemon 运行时目录与 socket 路径（pi-onedev#173；决议 #166 §2）。
 *
 * 默认 `${XDG_RUNTIME_DIR}/pi-onedev/daemon.sock`；**没有** XDG_RUNTIME_DIR 时回退到
 * `${tmpdir()}/pi-onedev-<uid>`——显式、per-uid、可测，绝不隐式落到 cwd（"相对路径"会让
 * 两个不同 cwd 的 Pi 各自起一个 daemon，正是要禁止的隐性分裂）。
 *
 * 目录安全（三档，全部 fail-closed）：
 *   - 不存在 ⇒ 建 0700（mkdir 后显式 chmod，umask 不得放宽）；
 *   - 已存在 ⇒ lstat 判类型（symlink/非目录一律拒）+ owner 必须是自己 + 收紧到 0700；
 *   - 任何 lstat/chmod 失败（EACCES 等）⇒ DAEMON_SOCKET_INSECURE，**不 unlink、不另起**。
 *
 * 🔴 为什么用 lstat 而不是 stat：stat 会跟随 symlink，于是"目录是个链接"会被当成合法目录，
 * 权限被 chmod 到链接**目标**上（可能是别人拥有的目录）。lstat 判类型是本票的硬判据。
 */
import { type Stats, chmodSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { currentUid, errnoCode, errorMessage, insecureError } from "./fs-errors.js";

const DIR_NAME = "pi-onedev";
const SOCKET_NAME = "daemon.sock";

export interface DaemonPaths {
	runtimeDir: string;
	socketPath: string;
	lockPath: string;
	statePath: string;
}

export interface PathOptions {
	env?: NodeJS.ProcessEnv;
	runtimeDir?: string;
	socketPath?: string;
	uid?: number;
	tmpDir?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** 运行时目录的默认值（XDG 优先，否则 tmpdir 下的 per-uid 目录）。 */
function defaultRuntimeDir(env: NodeJS.ProcessEnv, uid: number, tmp = tmpdir()): string {
	const override = nonEmpty(env.PI_ONEDEV_RUNTIME_DIR);
	if (override !== undefined) return path.resolve(override);
	const xdg = nonEmpty(env.XDG_RUNTIME_DIR);
	if (xdg !== undefined) return path.join(path.resolve(xdg), DIR_NAME);
	return path.join(path.resolve(tmp), `${DIR_NAME}-${String(uid)}`);
}

export function resolveDaemonPaths(opts: PathOptions = {}): DaemonPaths {
	const env = opts.env ?? process.env;
	const uid = currentUid(opts.uid);
	const socketOverride = nonEmpty(opts.socketPath) ?? nonEmpty(env.PI_ONEDEV_SOCKET_PATH);
	const runtimeDir =
		socketOverride !== undefined
			? path.dirname(socketOverride)
			: opts.runtimeDir !== undefined
				? path.resolve(opts.runtimeDir)
				: defaultRuntimeDir(env, uid, opts.tmpDir);
	const socketPath =
		socketOverride !== undefined ? socketOverride : path.join(runtimeDir, SOCKET_NAME);
	return {
		runtimeDir,
		socketPath,
		lockPath: path.join(runtimeDir, "daemon.lock"),
		statePath: path.join(runtimeDir, "daemon.state.json"),
	};
}

function describeType(st: Stats): string {
	if (st.isSymbolicLink()) return "a symbolic link";
	if (st.isDirectory()) return "a directory";
	if (st.isFile()) return "a regular file";
	if (st.isSocket()) return "a socket";
	return "an unsupported file type";
}

/**
 * 建立/校验运行时目录。返回真实 mode（0600/0700 语义的唯一事实来源）。
 * 已存在但过宽 ⇒ 收紧；symlink / 非目录 / 非自己 owner ⇒ 结构化失败且**不改动**它。
 */
export function ensureRuntimeDir(
	dir: string,
	opts: { uid?: number } = {}
): {
	created: boolean;
	mode: number;
} {
	const uid = currentUid(opts.uid);
	let existing: Stats | null = null;
	try {
		existing = lstatSync(dir);
	} catch (err) {
		if (errnoCode(err) !== "ENOENT")
			throw insecureError(`cannot inspect daemon runtime directory ${dir}: ${errorMessage(err)}`);
	}
	if (existing !== null) {
		if (!existing.isDirectory())
			throw insecureError(
				`refusing to use daemon runtime directory ${dir}: expected a directory owned by this user, found ${describeType(existing)}`
			);
		if (existing.uid !== uid)
			throw insecureError(
				`refusing to use daemon runtime directory ${dir}: owner uid ${String(existing.uid)} is not this process (uid ${String(uid)})`
			);
		if ((existing.mode & 0o777) !== 0o700) {
			try {
				chmodSync(dir, 0o700);
			} catch (err) {
				throw insecureError(
					`cannot tighten daemon runtime directory ${dir} to 0700: ${errorMessage(err)}`
				);
			}
		}
		return { created: false, mode: 0o700 };
	}
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// recursive mkdir 会静默接受"已存在的 symlink-to-dir"⇒ 建后必须 lstat 复验。
		const after = lstatSync(dir);
		if (!after.isDirectory() || after.isSymbolicLink())
			throw insecureError(
				`refusing to use daemon runtime directory ${dir}: after mkdir it is ${describeType(after)}`
			);
		if (after.uid !== uid)
			throw insecureError(
				`daemon runtime directory ${dir} is owned by uid ${String(after.uid)}, not this process (uid ${String(uid)})`
			);
		chmodSync(dir, 0o700);
	} catch (err) {
		if (err instanceof Error && err.name === "OneDevError") throw err;
		throw insecureError(`cannot create daemon runtime directory ${dir}: ${errorMessage(err)}`);
	}
	return { created: true, mode: 0o700 };
}
