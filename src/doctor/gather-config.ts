/**
 * 配置与账号解析的采集（pi-onedev#176 第 1–2 层）。
 *
 * 唯一口径：**复用生产解析链**（`loadClientConfig` + `resolveClientTargetFrom`
 * = loadConfig + resolveAccount + describeAccount），doctor 不另写一份。失败时保留
 * `cause.code`（CONFIG_INVALID 等），因为"改配置"与"查网络"是两条相反的行动路线，
 * 只有码能区分。
 *
 * 🔴 且**文件层与账号层分开**落在两个字段（`loadError` / `resolveError`）：
 * `/onedev-doctor typoo` 的文件是好的，把它报成"配置写坏了"会让人去重写 JSON。
 */
import { existsSync } from "node:fs";
import { type ClientConfig, loadClientConfig, resolveClientTargetFrom } from "../account-target.js";
import { DEFAULT_CONFIG_PATH, ENV_ACCOUNT_NAME } from "../config.js";
import type { ResolvedAccount } from "../types.js";
import { type StructuredError, secretsOf, statOrNull, structured } from "./gather-util.js";
import type { ConfigFacts } from "./layers/setup.js";

export interface ConfigIntake {
	facts: ConfigFacts;
	secrets: string[];
	/** 解析成功时的账号（doctor 只在有它时才去建客户端）。 */
	account: ResolvedAccount | null;
}

export function intakeConfig(
	accountParam: string | undefined,
	env: NodeJS.ProcessEnv
): ConfigIntake {
	const configPath = env.PI_ONEDEV_CONFIG_FILE ?? DEFAULT_CONFIG_PATH;
	const exists = existsSync(configPath);
	const st = exists ? statOrNull(configPath) : null;
	const facts: ConfigFacts = {
		configPath,
		exists,
		mode: st === null ? null : st.mode,
		size: st === null ? null : st.size,
		loadError: null,
		accounts: [],
		defaultAccount: null,
		resolved: null,
		resolveError: null,
	};
	// 两段**分开**的 try（#176 轮 2 / P2-1）：文件层与账号选择层的失败是两条相反的行动
	// 路线。把 resolveAccount 的 "unknown account" 塞进 loadError，会让 config.file 报
	// "配置写坏了"，而文件其实一个字节都没问题 —— 用户会去重写 JSON。
	let config: ClientConfig;
	try {
		config = loadClientConfig();
	} catch (err) {
		const error: StructuredError = structured(err);
		// 文件缺失/读不了/解析不了：病因码 CONFIG_INVALID 由 config.ts 的统一构造点给出。
		facts.loadError = error;
		return { facts, secrets: secretsOf(env, null), account: null };
	}
	try {
		const target = resolveClientTargetFrom(config, accountParam);
		facts.accounts = [...target.accounts];
		facts.defaultAccount = target.defaultAccount;
		facts.resolved = {
			name: target.account.name,
			server: target.account.server,
			login: target.descriptor.login,
			credentialKind: target.descriptor.credential.kind,
			selection: target.descriptor.selection.kind,
		};
		return { facts, secrets: secretsOf(env, target.account), account: target.account };
	} catch (err) {
		// 账号选择/描述失败（未知账号名、无 defaultAccount）：文件本身正常 ⇒ 只落 resolveError，
		// config.file 保持 PASS，指引指向 accounts[name]/defaultAccount/env 优先级。
		facts.resolveError = structured(err);
		return { facts, secrets: secretsOf(env, null), account: null };
	}
}

/** env 账号没有配置文件：报告里要如实说明身份来自环境，不伪装成"配置文件正常"。 */
export function accountNameOf(intake: ConfigIntake, env: NodeJS.ProcessEnv): string {
	if (intake.facts.resolved !== null) return intake.facts.resolved.name;
	return env.PI_ONEDEV_TOKEN ? ENV_ACCOUNT_NAME : "";
}
