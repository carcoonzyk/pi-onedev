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
import { doctorJsonFilePath, resolveDoctorJsonChannel } from "../src/doctor/json-exit.js";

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
