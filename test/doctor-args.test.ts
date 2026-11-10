/**
 * /onedev-doctor 的参数面（pi-onedev#176）：/onedev-doctor [account] [--json] [--help]。
 *
 * 判据全部是**行为**：未知参数必须响亮报错（不静默忽略），且报错文案点名字段与合法用法
 * ——"静默吞掉 --jsno（拼错）" 会让用户以为拿到了 JSON，实际拿到文本。
 */
import { describe, expect, it } from "vitest";
import { parseDoctorArgs } from "../src/doctor/args.js";
import { DoctorUsageError } from "../src/doctor/usage-error.js";

function usageErrorOf(argv: string): DoctorUsageError {
	try {
		parseDoctorArgs(argv);
	} catch (err) {
		if (err instanceof DoctorUsageError) return err;
		throw err;
	}
	throw new Error(`${JSON.stringify(argv)} 没有抛 DoctorUsageError（静默忽略？）`);
}

describe("doctor args（pi-onedev#176）", () => {
	it("空参数 = 检查默认账号、输出文本", () => {
		expect(parseDoctorArgs("")).toEqual({ mode: "report", account: undefined, json: false });
		expect(parseDoctorArgs("   ")).toEqual({ mode: "report", account: undefined, json: false });
	});

	it("单个位置参数 = 具名账号", () => {
		expect(parseDoctorArgs("work")).toEqual({ mode: "report", account: "work", json: false });
		expect(parseDoctorArgs("  work  ")).toEqual({ mode: "report", account: "work", json: false });
	});

	it("--json 可与账号同用，顺序无关", () => {
		expect(parseDoctorArgs("--json")).toEqual({ mode: "report", account: undefined, json: true });
		expect(parseDoctorArgs("work --json")).toEqual({
			mode: "report",
			account: "work",
			json: true,
		});
		expect(parseDoctorArgs("--json work")).toEqual({
			mode: "report",
			account: "work",
			json: true,
		});
	});

	it("--help / -h = 只打印用法", () => {
		expect(parseDoctorArgs("--help").mode).toBe("help");
		expect(parseDoctorArgs("-h").mode).toBe("help");
		expect(parseDoctorArgs("work --help").mode).toBe("help");
	});

	it("🔴 未知参数响亮报错：点名该参数 + 列出合法开关（不静默忽略）", () => {
		const err = usageErrorOf("--jsno");
		expect(err.message).toContain("--jsno");
		expect(err.message).toContain("--json");
		expect(err.message).toContain("--help");
		expect(err.message).toContain("/onedev-doctor");
	});

	it("🔴 多个账号参数报错并点名多余的那个", () => {
		const err = usageErrorOf("work prod");
		expect(err.message).toContain("prod");
		expect(err.message).toContain("/onedev-doctor [account]");
	});

	it("负控：合法的两个开关不得报错（上面几条不是把解析器关死）", () => {
		expect(() => parseDoctorArgs("--json --help")).not.toThrow();
		expect(() => parseDoctorArgs("--json work")).not.toThrow();
	});
});
