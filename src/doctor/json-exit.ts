/**
 * doctor `--json` 的机器可读出口（pi-onedev#182）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要这一层
 * ---------------------------------------------------------------------------
 * `--json` 的用途是"机器可读 / 可复制"，而报告原先只有 `ctx.ui.notify` 一个出口：
 *  - TUI：约 30 行后被截断/覆盖，复制不出来；
 *  - `pi -p`：print/json 模式**没有 UI**，stdout 一个字节都没有（命令确实执行了）。
 *
 * 出口判据是**单一事实源**（本文件），命令层只消费它的结论：
 *  - `mode ∈ {tui, rpc, json}` ⇒ 写文件：这三种模式下 stdout 被宿主占用（终端渲染 /
 *    协议流），往里注入裸 JSON 会污染宿主输出；
 *  - `mode === "print"` ⇒ 写 stdout：这就是 `pi -p` 的机器面；
 *  - 无 mode（老宿主 / 测试注入）⇒ stdout 非 TTY 就写 stdout，否则写文件。
 *
 * 文本与 JSON 仍然同源：调用方传进来的就是 `renderJson(report)` 的字节，这里只决定
 * **交付到哪**，不做任何重新序列化（重新序列化就是第二条真相源）。
 *
 * 🔴 无 UI 的通告面：`mode === "json"` 落盘，而 json/print 模式下宿主注入的 `notify` 是
 * 空操作（docs/extensions.md「JSON and print modes have no UI」）。所以"已写入 <path>"与
 * 写失败通告在无 UI 时由命令层走 **stderr**（`writeFd2`）—— 否则文件写了、路径永不呈现，
 * 与 #182 要治的"命令执行了但零可观测产物"同类。
 *
 * 🔴 为什么 stdout 走 `writeSync(1, …)` 而不是 `process.stdout.write`：
 * 宿主在 print/TUI 启动时**接管**了 `process.stdout.write` 并把它转投 stderr
 * （`@earendil-works/pi-coding-agent` 的 `core/output-guard.js`：`takeOverStdout()`；
 * 真 stdout 只留给宿主的最终文本）。这正是 #182 里 "pi -p 下 stdout 一个字节都没有" 的
 * 机理：扩展调 `process.stdout.write` 写的是 stderr。所以机器出口必须直接写 **fd 1**。
 */
import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import * as path from "node:path";

export type DoctorJsonChannel = "stdout" | "file";

export interface DoctorJsonDelivery {
	channel: DoctorJsonChannel;
	/** channel === "file" 时：写出的绝对路径（通知里必须点名它）。 */
	path?: string;
}

export interface DoctorJsonExitDeps {
	/** 宿主运行模式（`ExtensionContext.mode`）；undefined = 老宿主 / 测试注入。 */
	mode: string | undefined;
	/** 出口判据的另一半：stdout 被重定向（非 TTY）时也按机器面处理。 */
	stdoutIsTTY: boolean | undefined;
	/** 环境变量表（只看 `XDG_STATE_HOME`；显式传入便于测试，不读全局单例）。 */
	env: Record<string, string | undefined>;
	/** 报告生成时刻（ISO）；同一份报告 ⇒ 同一个文件名（可复现，不另取时钟）。 */
	generatedAt: string;
	/**
	 * stdout 字节出口（默认 `writeSync(1, …)`，见文件头）。
	 * 仅测试注入：让"命令层交付了什么字节"可在进程内断言；生产路径不传。
	 */
	writeStdout?: (text: string) => void;
	/**
	 * stderr 字节出口（默认 fd 2）：**无 UI 时**路径与失败的唯一可观测面
	 * （print/json 模式的 notify 是空操作，见 docs/extensions.md）。
	 */
	writeStderr?: (text: string) => void;
}

/** 单次写：返回**实际写入的字节数**（真实 fd 允许短写，0 = 对端不接）。 */
export type FdWriteOnce = (buf: Buffer, offset: number) => number;

/**
 * 把一个 fd 写满（P2-3 的接缝）。
 *
 * 独立成导出函数是为了让"短写 / EAGAIN"能在进程内被真实驱动：真实 fd（管道、非阻塞
 * tty）的 `writeSync` 返回值本来就可以小于请求长度，把返回值丢掉就是**静默截断**。
 */
export function writeAllToFd(
	text: string,
	writeOnce: FdWriteOnce,
	sleep: (ms: number) => void = sleepSync
): void {
	const buf = Buffer.from(text, "utf8");
	let offset = 0;
	let retries = 0;
	while (offset < buf.length) {
		let written: number;
		try {
			written = writeOnce(buf, offset);
		} catch (err) {
			// 非阻塞 fd 满时会 EAGAIN：退避后从**同一个偏移**继续，绝不重写已交付的字节。
			if ((err as NodeJS.ErrnoException)?.code === "EAGAIN" && retries < EAGAIN_RETRIES) {
				retries += 1;
				sleep(1);
				continue;
			}
			throw err;
		}
		if (written <= 0) {
			// 0 = 对端不再接收（管道读端关闭）。这不是"写完了"，不能当成功。
			throw new Error(`doctor --json: fd write returned ${String(written)} bytes (peer closed?)`);
		}
		offset += written;
	}
}

/** EAGAIN 的退避预算（1000 × 1ms）：给非阻塞 fd 一个机会，但绝不无限自旋。 */
const EAGAIN_RETRIES = 1000;

/** 同步退避（EAGAIN 用）：Node 没有同步 sleep，`Atomics.wait` 是唯一不阻塞事件循环之外的手段。 */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 生产 stdout 出口：绕过宿主对 `process.stdout.write` 的接管，直接写 fd 1。 */
function writeFd1(text: string): void {
	writeAllToFd(text, (buf, offset) => writeSync(1, buf, offset));
}

/** 生产 stderr 出口：无 UI 时的路径/失败通告（print/json 模式 notify 是空操作）。 */
export function writeFd2(text: string): void {
	writeAllToFd(text, (buf, offset) => writeSync(2, buf, offset));
}

export function resolveDoctorJsonChannel(
	mode: string | undefined,
	stdoutIsTTY: boolean | undefined
): DoctorJsonChannel {
	if (mode === "tui" || mode === "rpc" || mode === "json") return "file";
	if (mode === "print") return "stdout";
	return stdoutIsTTY === true ? "file" : "stdout";
}

/**
 * 落盘路径：`$XDG_STATE_HOME/pi-onedev/doctor-<ts>.json`；
 * `XDG_STATE_HOME` 未设置时回退 `/mnt/tmp/pi-onedev-doctor-<ts>.json`（决议 #182 §1）。
 */
export function doctorJsonFilePath(
	env: Record<string, string | undefined>,
	generatedAt: string
): string {
	const stamp = generatedAt.replace(/[:.]/g, "-");
	const stateHome = env.XDG_STATE_HOME?.trim();
	if (stateHome !== undefined && stateHome.length > 0) {
		return path.join(stateHome, "pi-onedev", `doctor-${stamp}.json`);
	}
	return path.join("/mnt/tmp", `pi-onedev-doctor-${stamp}.json`);
}

/**
 * 交付完整 JSON 字节流，返回实际出口（命令层据此决定通知文案）。
 *
 * 失败（目录不可写等）**不静默**：异常原样上抛，命令层转成 error 级通知并点名路径。
 */
export function deliverDoctorJson(json: string, deps: DoctorJsonExitDeps): DoctorJsonDelivery {
	const channel = resolveDoctorJsonChannel(deps.mode, deps.stdoutIsTTY);
	if (channel === "stdout") {
		(deps.writeStdout ?? writeFd1)(`${json}\n`);
		return { channel };
	}
	const filePath = doctorJsonFilePath(deps.env, deps.generatedAt);
	mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	// 0600：报告含账号/服务端/配置路径（已脱敏，但仍属本机诊断面，不给同机其它用户读）。
	writeFileSync(filePath, `${json}\n`, { encoding: "utf8", mode: 0o600 });
	return { channel, path: filePath };
}
