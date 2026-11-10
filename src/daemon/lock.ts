/**
 * 跨进程所有权锁（pi-onedev#173；决议 #166 §1）。
 *
 * 形态：`<runtimeDir>/daemon.lock`（0600）**首次创建用 O_EXCL**（`open(..., "wx")`，内核级原子），
 * 内容记 `{pid, instanceId, startedAt}`——那是**诊断**记录，不是所有权判据。
 *
 * 三条边界：
 *  1. **顺序**：先拿锁，再碰 socket。未获锁的实例不得 bind / 删除 / 改写 socket（调用方纪律）。
 *  2. **不删锁文件**：正常退出只关 fd，文件留在盘上（删了就是 inode 竞争）。因此"活着/死了"必须由
 *     **pid 存活 + 进程启动时间 + uid 归属**三件联合判定；已死持有者的陈旧锁由接替者用 `rename`
 *     原子移开（同一时刻只有一个 rename 能成功），随后 `open(O_EXCL)` 重建 ⇒ 旧 inode 被换掉、
 *     无覆盖竞态。
 *
 *     🔴 为什么启动时间必须参与（轮 2 / W-1）：只判 pid 是否存在时，**PID 复用**会让接替者
 *     把一把真正死亡的锁当成活锁——响亮但永久的失败（用户只能手删锁文件）。锁里记的
 *     `startedAt` 与 /proc/<pid> 的进程启动时间交叉校验后，复用出来的陌生进程会被正确
 *     判成"这不是原来那条生命"。
 *  3. **fail-closed**：锁文件 owner 不是自己 ⇒ DAEMON_SOCKET_INSECURE，绝不接管别人的锁。
 *
 * 为什么不用 flock：Node 不暴露 flock(2)；O_EXCL（本票显式允许）+ rename 接管已能给出
 * "至多一个持有者"的机械保证，且锁内容对诊断完全够用。
 */
import {
	type Stats,
	closeSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { currentUid, errnoCode, errorMessage, insecureError } from "./fs-errors.js";

export interface LockOwner {
	pid: number;
	instanceId: string;
	startedAt: string;
}

export interface AcquireLockOptions {
	lockPath: string;
	instanceId: string;
	now?: () => number;
	/** 持有者存活判据（默认：pid 存活 + 进程启动时间吻合）。测试可注入。 */
	isOwnerAlive?: (owner: LockOwner) => boolean;
	uid?: number;
	readDelayMs?: number;
	maxAttempts?: number;
}

export interface OwnershipLock {
	path: string;
	owner: LockOwner;
	/** 只关 fd，**不 unlink**（删锁文件 = inode 竞争）。 */
	release(): void;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** pid 层面的存活判据：kill(pid,0)；EPERM 说明进程存在但属于别人 ⇒ 视为活着（fail-closed）。 */
function aliveByPid(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return errnoCode(err) === "EPERM";
	}
}

/** 锁记录的启动时间与真实进程启动时间允许的偏差（秒级时钟粒度 + 拿锁到写锁的耗时）。 */
const START_TIME_TOLERANCE_MS = 5000;

/**
 * 进程真实启动时间（Linux：`/proc/<pid>` 目录的 ctime 就是该进程的创建时刻）。
 * 拿不到（非 Linux / 权限 / 进程刚退出）⇒ null，调用方必须**不据此夺锁**。
 */
function processStartMs(pid: number): number | null {
	try {
		const st = lstatSync(`/proc/${String(pid)}`);
		const ms = st.ctimeMs;
		return Number.isFinite(ms) ? ms : null;
	} catch {
		return null;
	}
}

/**
 * 默认存活判据（唯一判据）：pid 活着 **且** 启动时间吻合。
 *
 * 三种"不确定"一律按**活着**处理（fail-closed：宁可响亮失败，也不抢活着的 daemon 的锁）：
 *  - pid 就是自己（本进程持有，不存在复用问题）；
 *  - 锁里的 startedAt 不可解析；
 *  - 平台拿不到进程启动时间。
 */
function defaultIsOwnerAlive(owner: LockOwner): boolean {
	if (!aliveByPid(owner.pid)) return false;
	if (owner.pid === process.pid) return true;
	const startedAt = Date.parse(owner.startedAt);
	if (Number.isNaN(startedAt)) return true;
	const actual = processStartMs(owner.pid);
	if (actual === null) return true;
	return Math.abs(actual - startedAt) <= START_TIME_TOLERANCE_MS;
}

export function readLockOwner(lockPath: string): LockOwner | null {
	let text: string;
	try {
		text = readFileSync(lockPath, "utf8");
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
	if (typeof rec.pid !== "number" || !Number.isInteger(rec.pid)) return null;
	if (typeof rec.instanceId !== "string" || rec.instanceId.length === 0) return null;
	if (typeof rec.startedAt !== "string") return null;
	return { pid: rec.pid, instanceId: rec.instanceId, startedAt: rec.startedAt };
}

function writeOwner(fd: number, owner: LockOwner): void {
	const bytes = Buffer.from(`${JSON.stringify(owner)}\n`, "utf8");
	writeSync(fd, bytes, 0, bytes.length, 0);
	fsyncSync(fd);
}

/**
 * 申请所有权锁：拿到返回 lock，别人活着持有返回 null，环境不安全抛 DAEMON_SOCKET_INSECURE。
 */
export async function acquireOwnershipLock(
	opts: AcquireLockOptions
): Promise<OwnershipLock | null> {
	const uid = currentUid(opts.uid);
	const isOwnerAlive = opts.isOwnerAlive ?? defaultIsOwnerAlive;
	const maxAttempts = opts.maxAttempts ?? 6;
	const readDelayMs = opts.readDelayMs ?? 60;
	const now = opts.now ?? Date.now;

	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		let fd: number;
		try {
			// 🔴 内核级原子占用：O_CREAT|O_EXCL。两个并发进程里只有一个能拿到新 inode。
			fd = openSync(opts.lockPath, "wx", 0o600);
		} catch (err) {
			const code = errnoCode(err);
			if (code === "EACCES" || code === "EPERM" || code === "EROFS")
				throw insecureError(
					`cannot create daemon ownership lock ${opts.lockPath}: ${errorMessage(err)}`
				);
			if (code !== "EEXIST")
				throw insecureError(
					`cannot create daemon ownership lock ${opts.lockPath}: ${errorMessage(err)}`
				);
			const owner = inspectExisting(opts.lockPath, uid);
			if (owner !== null && isOwnerAlive(owner)) return null;
			if (owner === null) {
				// 可能是"刚创建还没写完内容"的竞争者：短暂等待后复读，仍为空才判陈旧。
				await delay(readDelayMs);
				const reread = inspectExisting(opts.lockPath, uid);
				if (reread !== null && isOwnerAlive(reread)) return null;
			}
			// 陈旧：把旧 inode 原子移开（同名墓碑覆盖写，不累积），下一轮 O_EXCL 重建。
			try {
				renameSync(opts.lockPath, `${opts.lockPath}.stale`);
			} catch (renameErr) {
				if (errnoCode(renameErr) !== "ENOENT")
					throw insecureError(
						`cannot reclaim stale daemon ownership lock ${opts.lockPath}: ${errorMessage(renameErr)}`
					);
			}
			continue;
		}
		const owner: LockOwner = {
			pid: process.pid,
			instanceId: opts.instanceId,
			startedAt: new Date(now()).toISOString(),
		};
		let okay = false;
		try {
			writeOwner(fd, owner);
			const readBack = readLockOwner(opts.lockPath);
			okay = readBack !== null && readBack.instanceId === opts.instanceId;
		} catch (err) {
			closeSync(fd);
			throw insecureError(
				`cannot record daemon ownership in ${opts.lockPath}: ${errorMessage(err)}`
			);
		}
		if (!okay) {
			closeSync(fd);
			continue;
		}
		return {
			path: opts.lockPath,
			owner,
			release() {
				try {
					closeSync(fd);
				} catch {
					// 已关闭（重复 release）：无副作用。
				}
			},
		};
	}
	return null;
}

/** 读既有锁并做 uid 归属校验（别人的锁文件 ⇒ 结构化失败，不接管）。 */
function inspectExisting(lockPath: string, uid: number): LockOwner | null {
	let st: Stats;
	try {
		st = lstatSync(lockPath);
	} catch (err) {
		if (errnoCode(err) === "ENOENT") return null;
		throw insecureError(`cannot inspect daemon ownership lock ${lockPath}: ${errorMessage(err)}`);
	}
	if (st.isSymbolicLink())
		throw insecureError(`refusing to use daemon ownership lock ${lockPath}: it is a symbolic link`);
	if (st.uid !== uid)
		throw insecureError(
			`refusing to use daemon ownership lock ${lockPath}: owner uid ${String(st.uid)} is not this process (uid ${String(uid)})`
		);
	return readLockOwner(lockPath);
}
