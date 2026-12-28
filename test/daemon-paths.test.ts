/**
 * daemon 路径 / 权限 / 所有权锁 / 入口解析（pi-onedev#173；决议 #166 §1/§2）。
 *
 * 判据全部打在**文件系统真实事实**上（lstat 的 mode/uid/ino、锁文件内容），不读源码文本：
 *  - 默认 socket 路径与 per-uid 回退必须显式且可测（不得隐式落到 cwd）；
 *  - 目录 0700、锁 0600、socket 建后显式 0600；
 *  - 拒 symlink（lstat 判类型，不是 stat）；EACCES / 非自己 owner / 路径类型异常 ⇒ 结构化失败，
 *    **不 unlink 别人、不另起**；
 *  - 所有权锁：首个 O_EXCL 创建者胜出，死者持有的陈旧锁可被接管（旧 inode 被换掉）。
 *
 * 🔴 破坏性证明靶点：把 prepareSocketFile 的 `lstat` 换成 `stat`（跟随 symlink），
 * "symlink ⇒ 结构化失败" 用例立刻红在**目标文件仍存在**的断言行上。
 */
import { spawn } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveDaemonEntry } from "../src/daemon/entry.js";
import { type LockOwner, acquireOwnershipLock, readLockOwner } from "../src/daemon/lock.js";
import { ensureRuntimeDir, resolveDaemonPaths } from "../src/daemon/paths.js";
import { enforceSocketFileSecurity, prepareSocketFile } from "../src/daemon/socket-file.js";
import { OneDevError } from "../src/runtime/error.js";

const SANDBOX = mkdtempSync("/mnt/tmp/w3-paths-");
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

let seq = 0;
function uniqueDir(): string {
	seq += 1;
	return path.join(SANDBOX, `d${String(seq)}`);
}

/** 病因码（结构化失败的唯一判据；message 文案不是判据）。 */
function causeCode(err: unknown): string | undefined {
	return err instanceof OneDevError ? err.cause?.code : undefined;
}

/** 拿一个"真实存在过、进程已被 SIGKILL"的陈旧 socket 文件。 */
async function staleSocketFile(socketPath: string): Promise<void> {
	const child = spawn(
		process.execPath,
		// 🔴 包是 "type": "module" ⇒ `-e` 按 ESM 解析（require 不存在）；必须显式 --input-type=module。
		[
			"--input-type=module",
			"-e",
			`import net from "node:net"; net.createServer().listen(process.argv[1], () => process.stdout.write("ready\\n"));`,
			socketPath,
		],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("stale socket child never became ready")),
			5000
		);
		child.stdout?.on("data", (chunk: Buffer) => {
			if (chunk.toString().includes("ready")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("error", reject);
	});
	child.kill("SIGKILL");
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	if (!lstatSync(socketPath).isSocket())
		throw new Error("child did not leave a socket file behind");
}

describe("默认 socket 路径：XDG_RUNTIME_DIR 与显式 per-uid 回退（#166 §2）", () => {
	it("默认 = ${XDG_RUNTIME_DIR}/pi-onedev/daemon.sock（dir 与 lock 同源）", () => {
		const p = resolveDaemonPaths({ env: { XDG_RUNTIME_DIR: "/run/user/1000" }, uid: 1000 });
		expect(p.runtimeDir).toBe("/run/user/1000/pi-onedev");
		expect(p.socketPath).toBe("/run/user/1000/pi-onedev/daemon.sock");
		expect(p.lockPath).toBe("/run/user/1000/pi-onedev/daemon.lock");
		expect(p.statePath).toBe("/run/user/1000/pi-onedev/daemon.state.json");
	});

	it("无 XDG_RUNTIME_DIR ⇒ 显式 per-uid 目录，绝不隐式落 cwd", () => {
		const p = resolveDaemonPaths({ env: {}, uid: 7, tmpDir: "/mnt/tmp" });
		expect(p.runtimeDir).toBe("/mnt/tmp/pi-onedev-7");
		expect(p.socketPath).toBe("/mnt/tmp/pi-onedev-7/daemon.sock");
		expect(p.socketPath.startsWith("\\/") || path.isAbsolute(p.socketPath)).toBe(true);
		expect(p.socketPath.includes(`${path.sep}${path.basename(process.cwd())}${path.sep}`)).toBe(
			false
		);
	});

	it("PI_ONEDEV_RUNTIME_DIR / PI_ONEDEV_SOCKET_PATH 是唯一覆盖入口", () => {
		const a = resolveDaemonPaths({
			env: { PI_ONEDEV_RUNTIME_DIR: "/mnt/tmp/rd" },
			uid: 1,
			tmpDir: "/nope",
		});
		expect(a.runtimeDir).toBe("/mnt/tmp/rd");
		expect(a.socketPath).toBe("/mnt/tmp/rd/daemon.sock");
		const b = resolveDaemonPaths({
			env: { PI_ONEDEV_SOCKET_PATH: "/mnt/tmp/x/y.sock" },
			uid: 1,
			tmpDir: "/nope",
		});
		expect(b.socketPath).toBe("/mnt/tmp/x/y.sock");
		expect(b.runtimeDir).toBe("/mnt/tmp/x");
	});
});

describe("运行时目录：0700 + owner 校验（#166 §2）", () => {
	it("新建目录 mode=0700（created=true），二次调用 created=false 且仍是 0700", () => {
		const dir = uniqueDir();
		expect(ensureRuntimeDir(dir)).toEqual({ created: true, mode: 0o700 });
		expect(lstatSync(dir).mode & 0o777).toBe(0o700);
		expect(ensureRuntimeDir(dir)).toEqual({ created: false, mode: 0o700 });
	});

	it("既有目录权限过宽 ⇒ 收紧到 0700（不因为「已存在」就放行）", () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o777 });
		chmodSync(dir, 0o777);
		expect(ensureRuntimeDir(dir)).toEqual({ created: false, mode: 0o700 });
		expect(lstatSync(dir).mode & 0o777).toBe(0o700);
	});

	it("symlink 目录 ⇒ DAEMON_SOCKET_INSECURE，且目标目录权限/target 不被改写", () => {
		const target = uniqueDir();
		mkdirSync(target, { mode: 0o755 });
		chmodSync(target, 0o755);
		const link = `${uniqueDir()}-link`;
		symlinkSync(target, link);
		let caught: unknown;
		try {
			ensureRuntimeDir(link);
		} catch (err) {
			caught = err;
		}
		expect(causeCode(caught)).toBe("DAEMON_SOCKET_INSECURE");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(lstatSync(target).mode & 0o777).toBe(0o755);
	});

	it("目录 owner 不是自己 ⇒ DAEMON_SOCKET_INSECURE，且不改别人的权限", () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o755 });
		chmodSync(dir, 0o755);
		let caught: unknown;
		try {
			ensureRuntimeDir(dir, { uid: 99999 });
		} catch (err) {
			caught = err;
		}
		expect(causeCode(caught)).toBe("DAEMON_SOCKET_INSECURE");
		expect(lstatSync(dir).mode & 0o777).toBe(0o755);
	});
});

describe("socket 文件：lstat 判类型、只回收 socket、建后 0600（#166 §2）", () => {
	it("symlink 指向**真 socket** ⇒ DAEMON_SOCKET_INSECURE（stat 会被骗过，lstat 不会）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const target = path.join(dir, "real.sock");
		// 真 socket（指向死进程也无所谓）：stat 会跟着链接看到"这是一个 socket"，于是回收逻辑
		// 会把**链接**当成遗留物删掉并重新 bind —— 正是 lstat 判类型要拦住的那一步。
		await staleSocketFile(target);
		const link = path.join(dir, "daemon.sock");
		symlinkSync(target, link);
		let caught: unknown;
		try {
			prepareSocketFile(link);
		} catch (err) {
			caught = err;
		}
		expect(causeCode(caught)).toBe("DAEMON_SOCKET_INSECURE");
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(lstatSync(target).isSocket()).toBe(true);
	});

	it("普通文件 ⇒ DAEMON_SOCKET_INSECURE 且不删除", () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const p = path.join(dir, "daemon.sock");
		writeFileSync(p, "keep-me");
		let caught: unknown;
		try {
			prepareSocketFile(p);
		} catch (err) {
			caught = err;
		}
		// 不是"任何错误都算"：必须点名 DAEMON_SOCKET_INSECURE（否则 TODO 占位抛错也能骗过）。
		expect(causeCode(caught)).toBe("DAEMON_SOCKET_INSECURE");
		expect(readFileSync(p, "utf8")).toBe("keep-me");
	});

	it("陈旧 socket（进程已被 SIGKILL）⇒ 持锁者可回收并重建", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const p = path.join(dir, "daemon.sock");
		await staleSocketFile(p);
		expect(prepareSocketFile(p)).toEqual({ replaced: true });
		expect(() => lstatSync(p)).toThrow();
		expect(prepareSocketFile(p)).toEqual({ replaced: false });
	});

	it("建立后显式 0600，并返回 owner/identity（供收尾时校验不误删继任者）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const p = path.join(dir, "daemon.sock");
		const net = await import("node:net");
		const server = net.createServer();
		await new Promise<void>((resolve) => server.listen(p, resolve));
		const sec = enforceSocketFileSecurity(p);
		expect(sec.mode).toBe(0o600);
		expect(lstatSync(p).mode & 0o777).toBe(0o600);
		expect(sec.uid).toBe(process.getuid?.() ?? 0);
		expect(typeof sec.identity.ino).toBe("number");
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
});

describe("跨进程所有权锁：O_EXCL 仲裁 + 死者接替（#166 §1）", () => {
	it("首个申请者拿到锁：锁文件 0600，内容记 pid + instanceId + startedAt", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const lock = await acquireOwnershipLock({ lockPath, instanceId: "inst-A" });
		expect(lock).not.toBeNull();
		expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
		const owner = readLockOwner(lockPath) as LockOwner;
		expect(owner.pid).toBe(process.pid);
		expect(owner.instanceId).toBe("inst-A");
		expect(Number.isNaN(Date.parse(owner.startedAt))).toBe(false);
		lock?.release();
	});

	it("持有者活着 ⇒ 第二个申请者拿不到（null），锁文件与其内容都不被改写", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const first = await acquireOwnershipLock({ lockPath, instanceId: "inst-A" });
		const before = readFileSync(lockPath, "utf8");
		const second = await acquireOwnershipLock({
			lockPath,
			instanceId: "inst-B",
			isOwnerAlive: () => true,
		});
		expect(second).toBeNull();
		expect(readFileSync(lockPath, "utf8")).toBe(before);
		expect(readLockOwner(lockPath)?.instanceId).toBe("inst-A");
		first?.release();
	});

	it("持有者已死 ⇒ 接管成功：旧 inode 被换掉，内容变成新持有者", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const first = await acquireOwnershipLock({ lockPath, instanceId: "inst-A" });
		const inoBefore = lstatSync(lockPath).ino;
		first?.release();
		const second = await acquireOwnershipLock({
			lockPath,
			instanceId: "inst-B",
			isOwnerAlive: () => false,
		});
		expect(second).not.toBeNull();
		expect(readLockOwner(lockPath)?.instanceId).toBe("inst-B");
		expect(lstatSync(lockPath).ino).not.toBe(inoBefore);
		second?.release();
	});

	it("默认存活判据（不注入）：上一任进程已退出、锁留在盘上 ⇒ 接管成功", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		// 真实子进程：拿锁 → 正常退出（不删锁文件）⇒ 盘上留下一个"持有者已死"的锁。
		const distLock = path.resolve(import.meta.dirname, "..", "dist", "daemon", "lock.js");
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { acquireOwnershipLock } from ${JSON.stringify(distLock)}; const l = await acquireOwnershipLock({ lockPath: process.argv[1], instanceId: "inst-child" }); process.exit(l === null ? 3 : 0);`,
				lockPath,
			],
			{ stdio: ["ignore", "pipe", "pipe"] }
		);
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
		expect(child.exitCode).toBe(0);
		expect(readLockOwner(lockPath)?.instanceId).toBe("inst-child");
		// 不注入 isAlive：判据必须是"真的探测到 pid 已死"（process.kill(pid,0) → ESRCH）。
		const taken = await acquireOwnershipLock({ lockPath, instanceId: "inst-successor" });
		expect(taken).not.toBeNull();
		expect(readLockOwner(lockPath)?.instanceId).toBe("inst-successor");
		taken?.release();
	});

	it("锁文件 owner 不是自己 ⇒ DAEMON_SOCKET_INSECURE（不接管别人的锁）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		await acquireOwnershipLock({ lockPath, instanceId: "inst-A" });
		await expect(
			acquireOwnershipLock({
				lockPath,
				instanceId: "inst-B",
				uid: 99999,
				isOwnerAlive: () => false,
			})
		).rejects.toMatchObject({ cause: { code: "DAEMON_SOCKET_INSECURE" } });
	});
});

/**
 * 进程启动身份（#173 轮 3 / P1-1）：判据是 `/proc/<pid>/stat` 的 **starttime ticks**
 * （内核给每条生命分配、终身不变、与任何墙钟无关），**逐值**比较。
 *
 * 病史（轮 2 的 W-1 被反向修坏）：上一轮拿 `/proc/<pid>` 目录的 **ctime** 当"进程启动时间"。
 * 本机实测不成立——活着的 pid 1421（2026-11-06 启动）其 /proc ctime 已被重写成 2026-11-10，
 * 偏差 3.4e8 ms ≫ 上一轮 5s 容差 ⇒ 生产判据把**活锁**判成陈旧并 rename 抢锁，接替者随后
 * unlink 活 daemon 的 socket ⇒ 双 daemon 静默分裂（违反 #166 §1「至多一个持有者」）。
 *
 * 下面三条判据都**不**使用 ctime/startedAt 做判据：
 *  1. 活 pid + 正确 ticks + **荒谬的 startedAt**（墙钟字段被重写）⇒ 不得抢（活锁就是活锁）；
 *  2. 活 pid + 另一条生命的 ticks（PID 复用）⇒ 必须判陈旧并接管，**即使 startedAt 正好是
 *     旧判据最喜欢的那个值**（把旧判据的理想输入喂给它，它也必须看 ticks）；
 *  3. 旧锁没有 ticks（无法证明是同一生命）⇒ fail-closed，不抢。
 *
 * 测试里解析 `/proc/<pid>/stat` 的 6 行小函数是**独立的 ground truth**（直接读内核文件），
 * 不调用生产侧的解析函数——否则就是自证循环（轮 2 的 P1-1 病因）。
 */
describe("进程启动身份：判据是 starttime ticks，不是墙钟（#173 轮 3 / P1-1）", () => {
	/** 起一个真实长寿子进程（它的 pid 就是"被复用的 pid"）。 */
	async function longLivedChild(): Promise<{ pid: number; stop(): void }> {
		const child = spawn(
			process.execPath,
			["--input-type=module", "-e", "setTimeout(() => {}, 60000)"],
			{
				stdio: "ignore",
			}
		);
		const pid = child.pid;
		if (pid === undefined) throw new Error("child failed to spawn");
		// 等 /proc/<pid>/stat 出现（spawn 返回后极短时间内可能还读不到）。
		for (let i = 0; i < 200; i += 1) {
			try {
				statSync(`/proc/${String(pid)}`);
				break;
			} catch {
				await new Promise((r) => setTimeout(r, 10));
			}
		}
		return { pid, stop: () => child.kill("SIGKILL") };
	}

	/**
	 * 独立解析 `/proc/<pid>/stat` 字段 22（starttime，单位 clock tick）。
	 *
	 * comm（字段 2）在括号里且可能含空格/括号 ⇒ 必须先切到**最后一个** ')' 再数字段：
	 * 剩余部分的第 0 项是字段 3（state），于是字段 22 的偏移是 22-3 = 19。
	 */
	function refStartTicks(pid: number): number {
		const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		const fields = stat
			.slice(close + 1)
			.trim()
			.split(/\s+/);
		const ticks = Number(fields[19]);
		if (!Number.isInteger(ticks)) throw new Error(`unparsable starttime for pid ${String(pid)}`);
		return ticks;
	}

	function writeOwnerFile(lockPath: string, owner: Record<string, unknown>): void {
		writeFileSync(lockPath, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
	}

	it("锁里记录的是本进程真实的 starttime ticks（不是 ctime / 不是 startedAt）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const lock = await acquireOwnershipLock({ lockPath, instanceId: "inst-self" });
		expect(lock).not.toBeNull();
		const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
		expect(raw.startTicks).toBe(refStartTicks(process.pid));
		lock?.release();
	});

	it("活 pid + 正确 ticks + 荒谬 startedAt ⇒ 不得抢（墙钟被重写不是夺锁理由）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const live = await longLivedChild();
		try {
			writeOwnerFile(lockPath, {
				pid: live.pid,
				instanceId: "inst-live",
				// 墙钟字段被重写到一天前（/proc 时间戳被内核刷新的真实形态）：诊断字段而已。
				startedAt: new Date(Date.now() - 86_400_000).toISOString(),
				startTicks: refStartTicks(live.pid),
			});
			const before = readFileSync(lockPath, "utf8");
			const taken = await acquireOwnershipLock({ lockPath, instanceId: "inst-intruder" });
			expect(taken).toBeNull();
			// 活锁的内容一个字节都不许变（抢锁 = rename + 重建，必然改写内容）。
			expect(readFileSync(lockPath, "utf8")).toBe(before);
			expect(readLockOwner(lockPath)?.instanceId).toBe("inst-live");
		} finally {
			live.stop();
		}
	});

	it("活 pid + 另一条生命的 ticks ⇒ 判陈旧并接管（PID 复用不得让接替永久失败）", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const ghost = await longLivedChild();
		try {
			// 把旧判据（ctime 对 startedAt）的**理想输入**喂给它：startedAt 精确等于 /proc ctime。
			writeOwnerFile(lockPath, {
				pid: ghost.pid,
				instanceId: "inst-ghost",
				startedAt: new Date(statSync(`/proc/${String(ghost.pid)}`).ctimeMs).toISOString(),
				// 但这个 pid 已经是另一条生命：ticks 对不上（PID 复用的真实形态）。
				// 用正偏移：新启动的 runner（uptime 短）里 ticks 可能小于 1_000_000，减成负数会被
				// readLockOwner 当成「缺 ticks」按 fail-closed 判活，测试就测不到接管路径了。
				startTicks: refStartTicks(ghost.pid) + 1_000_000,
			});
			const taken = await acquireOwnershipLock({ lockPath, instanceId: "inst-successor" });
			expect(taken).not.toBeNull();
			expect(readLockOwner(lockPath)?.instanceId).toBe("inst-successor");
			taken?.release();
		} finally {
			ghost.stop();
		}
	});

	it("旧锁没有 ticks（无法证明同一生命）⇒ fail-closed 不抢", async () => {
		const dir = uniqueDir();
		mkdirSync(dir, { mode: 0o700 });
		const lockPath = path.join(dir, "daemon.lock");
		const live = await longLivedChild();
		try {
			writeOwnerFile(lockPath, {
				pid: live.pid,
				instanceId: "inst-legacy",
				startedAt: new Date(statSync(`/proc/${String(live.pid)}`).ctimeMs).toISOString(),
			});
			const taken = await acquireOwnershipLock({ lockPath, instanceId: "inst-other" });
			expect(taken).toBeNull();
			expect(readLockOwner(lockPath)?.instanceId).toBe("inst-legacy");
		} finally {
			live.stop();
		}
	});
});

describe("daemon 入口：同源 import.meta.url 推导，不依赖 cwd（#166 §1）", () => {
	it("dist/daemon/ensure.js ⇒ 同目录 main.js", () => {
		const entry = resolveDaemonEntry("file:///repo/dist/daemon/ensure.js", () => true);
		expect(entry).toBe("/repo/dist/daemon/main.js");
	});

	it("源码直跑（vitest 载入 .ts）⇒ <repo>/dist/daemon/main.js", () => {
		const entry = resolveDaemonEntry("file:///repo/src/daemon/ensure.ts", () => true);
		expect(entry).toBe("/repo/dist/daemon/main.js");
	});

	it("无法识别的模块位置 ⇒ 结构化失败（不猜、不回退 cwd）", () => {
		let caught: unknown;
		try {
			resolveDaemonEntry("file:///repo/lib/whatever.js", () => true);
		} catch (err) {
			caught = err;
		}
		expect(causeCode(caught)).toBe("CONFIG_INVALID");
	});

	it("解析出的入口不存在 ⇒ 结构化失败（含可执行指引）", () => {
		expect(() => resolveDaemonEntry("file:///repo/dist/daemon/ensure.js", () => false)).toThrow(
			/dist\/daemon\/main\.js/
		);
	});
});
