/**
 * /onedev-doctor 的命令行（pi-onedev#176）：`[account] [--json] [--help]`。
 *
 * 唯一纪律：**未知参数响亮报错**。静默忽略的代价在 doctor 上是直接的——用户输
 * `--json` 的拼错版会拿到人读文本，却以为自己在解析 JSON（机器消费方随后 JSON.parse
 * 失败，报错点离病因有十万八千里）。所以这里只认白名单，其余一律 DoctorUsageError。
 */
import { DoctorUsageError } from "./usage-error.js";

export const DOCTOR_USAGE = [
	"用法：/onedev-doctor [account] [--json] [--help]",
	"  （无参数）      检查当前解析账号的全链健康",
	"  [account]       只检查该具名账号（不遍历触发其它账号的凭证）",
	"  --json          输出与文本同源的结构化报告（机器可读）",
	"  --help          只看用法",
].join("\n");

export interface DoctorInvocation {
	mode: "help" | "report";
	/** 省略 = 默认账号（显式 account > env 覆盖 > defaultAccount，与工具面同一口径）。 */
	account: string | undefined;
	json: boolean;
}

export function parseDoctorArgs(argv: string): DoctorInvocation {
	const tokens = argv
		.trim()
		.split(/\s+/)
		.filter((token) => token.length > 0);
	let account: string | undefined;
	let json = false;
	let help = false;
	for (const token of tokens) {
		if (token === "--json") {
			json = true;
			continue;
		}
		if (token === "--help" || token === "-h") {
			help = true;
			continue;
		}
		if (token.startsWith("-")) throw new DoctorUsageError(`未知参数 "${token}"。\n${DOCTOR_USAGE}`);
		if (account !== undefined)
			throw new DoctorUsageError(
				`只接受一个账号参数，多余的 "${token}" 无法解释。\n${DOCTOR_USAGE}`
			);
		account = token;
	}
	if (help) return { mode: "help", account, json };
	return { mode: "report", account, json };
}
