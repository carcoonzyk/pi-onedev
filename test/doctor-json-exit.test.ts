/**
 * 出口判据的纯函数表（pi-onedev#182）。
 *
 * 为什么值得单独一张表：`--json` 的字节流**写错地方**的代价不对称 ——
 *  - 写进 TUI 的 stdout ⇒ 破坏终端渲染；
 *  - 写进 `--mode rpc` / `--mode json` 的 stdout ⇒ 破坏宿主协议流（那些流有自己的
 *    framing，裸 JSON 会被下游当成一帧解析失败）。
 * 所以"哪种 mode 走哪个出口"必须是显式矩阵，而不是散在命令层的 if。
 */
import { describe, expect, it } from "vitest";
import {
	type FdWriteOnce,
	doctorJsonFilePath,
	resolveDoctorJsonChannel,
	writeAllToFd,
} from "../src/doctor/json-exit.js";

describe("doctor --json 出口判据（mode × stdout TTY）", () => {
	const table: Array<[string | undefined, boolean | undefined, "stdout" | "file", string]> = [
		["tui", true, "file", "TUI 的 stdout 是终端渲染面，裸 JSON 会污染它"],
		["tui", false, "file", "mode 比 TTY 更权威：tui 永远落盘"],
		["rpc", false, "file", "rpc 的 stdout 是协议流（不是给人看的）"],
		["json", false, "file", "json 模式的 stdout 是宿主事件流"],
		["print", true, "stdout", "print 即使 stdout 是 TTY，也是机器面"],
		["print", false, "stdout", "pi -p 的主路径：stdout 就是交付面"],
		[undefined, true, "file", "老宿主没有 mode：TTY 上不能注入裸 JSON"],
		[undefined, false, "stdout", "老宿主 + 重定向 ⇒ 机器面"],
		[undefined, undefined, "stdout", "未知 TTY（管道/测试）按机器面"],
	];
	it.each(table)("mode=%s stdoutTTY=%s ⇒ %s（%s）", (mode, tty, expected) => {
		expect(resolveDoctorJsonChannel(mode, tty)).toBe(expected);
	});
});

/**
 * P2-3：fd 写入必须写满。
 *
 * 判据不是"调用了 writeSync"，而是**真实 fd 语义**：`writeSync` 的返回值可以小于请求长度
 * （管道/非阻塞 fd），丢掉它 = 静默截断 JSON —— 正是 #182 要治的病。EAGAIN 同理：
 * 抛出来不重试就落进"写失败被吞"的黑洞。#182 的两条修复面在这里被钉死在字节上。
 */
describe("doctor --json 的 fd 写入（短写 / EAGAIN / 对端关闭）", () => {
	const payload = JSON.stringify({
		generatedAt: "2026-11-11T06:21:23.749Z",
		items: [{ id: "upstream.me", status: "PASS", detail: "认证通过 ✅" }],
	});

	/**
	 * 每次最多写 `chunk` 字节的"真实短写 fd"。
	 *
	 * 🔴 接收端按**字节**累积、最后才解码：如果逐块 `toString("utf8")`，被切断的多字节字符
	 * 会变成 U+FFFD —— 那是夹具在骗人，不是实现在截断（本轮实测踩过）。
	 */
	function shortWriter(chunk: number): { write: FdWriteOnce; text: () => string } {
		const parts: Buffer[] = [];
		return {
			write: (buf, offset) => {
				const n = Math.min(chunk, buf.length - offset);
				parts.push(Buffer.from(buf.subarray(offset, offset + n)));
				return n;
			},
			text: () => Buffer.concat(parts).toString("utf8"),
		};
	}

	it("短写必须续写：每次只写 7 字节也得到完整字节流（不得静默截断）", () => {
		const sink = shortWriter(7);
		writeAllToFd(payload, sink.write);
		expect(sink.text()).toBe(payload);
		// 多字节字符跨写入边界也必须完好（按字节偏移续写，不按字符）。
		expect(JSON.parse(sink.text())).toEqual(JSON.parse(payload) as unknown);
	});

	it("EAGAIN 退避重试后写完（不是一次性失败）", () => {
		const sink = shortWriter(5);
		let eagain = 0;
		writeAllToFd(
			payload,
			(buf, offset) => {
				if (eagain < 2) {
					eagain += 1;
					throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
				}
				return sink.write(buf, offset);
			},
			() => undefined
		);
		expect(eagain).toBe(2);
		expect(sink.text()).toBe(payload);
	});

	it("重试预算耗尽仍 EAGAIN ⇒ 抛错（绝不静默留半截 JSON）", () => {
		expect(() =>
			writeAllToFd(
				payload,
				() => {
					throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
				},
				() => undefined
			)
		).toThrow();
	});

	it("写 0 字节 = 对端已关闭 ⇒ 抛错（不能当成功）", () => {
		expect(() => writeAllToFd(payload, () => 0)).toThrow();
	});
});

describe("doctor --json 落盘路径（唯一来源：XDG_STATE_HOME）", () => {
	const stamp = "2026-11-11T06-21-23-749Z";
	it("XDG_STATE_HOME 已设置 ⇒ $XDG_STATE_HOME/pi-onedev/doctor-<ts>.json", () => {
		expect(doctorJsonFilePath({ XDG_STATE_HOME: "/mnt/tmp/xdg" }, "2026-11-11T06:21:23.749Z")).toBe(
			`/mnt/tmp/xdg/pi-onedev/doctor-${stamp}.json`
		);
	});
	it("未设置（或空串）⇒ /mnt/tmp/pi-onedev-doctor-<ts>.json 回退", () => {
		expect(doctorJsonFilePath({}, "2026-11-11T06:21:23.749Z")).toBe(
			`/mnt/tmp/pi-onedev-doctor-${stamp}.json`
		);
		expect(doctorJsonFilePath({ XDG_STATE_HOME: "   " }, "2026-11-11T06:21:23.749Z")).toBe(
			`/mnt/tmp/pi-onedev-doctor-${stamp}.json`
		);
	});
});
