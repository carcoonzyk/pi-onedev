/**
 * 进程内 single-flight 的**去重键**（pi-onedev#173；轮 4 / P2-1 从 `ensure.ts` 抽出）。
 *
 * 为什么单独成文件：`ensure.ts` 因两条病史各涨了一段注释后越过了 300 行健康基准线
 * （门禁 `check:file-size` 的 warn 档本来零告警）。抽出的部分只有"**什么算同一个启动意图**"
 * 这一件事——它与启动编排（启动门、探针、受控重载）是两类判据，混在一起会让后者更难读。
 *
 * 两条病史（判据的来源）：
 *  ① 轮 2 / W-2：键只有 `socketPath|replaceIncompatible` 时，两个调用方要不同的 `daemonEnv`
 *     （PI_ONEDEV_IDLE_MS / PI_VAULT_BIN / PI_ONEDEV_TOKEN…）或不同入口，却共用一个 promise
 *     ⇒ 后者的环境被前者静默决定。键必须包含它真正会影响的东西。
 *  ② 轮 3 / P2-2：`opts.env` 同样被漏掉——它既是本进程解析路径用的环境，也是 daemon 子进程
 *     继承的整套环境，所以**整套 env 进键**。
 *
 * 🔴 取**内容摘要**而不是对象身份/原文：两个调用方各自构造一个内容相同的 env 对象时，
 * 它们要的是同一个 daemon（必须共用一次启动）；而键会在内存里活到 promise 完成，不该把
 * token 原文塞进一个可能被调试器展开的字符串。
 */
import { createHash } from "node:crypto";

/** 参与去重键的输入（结构类型：`EnsureDaemonOptions` 直接满足，不反向 import 以避免环形依赖）。 */
export interface InflightKeyInput {
	/** true = 允许在证明空闲时替换不兼容 daemon（会改变本次启动的语义）。 */
	replaceIncompatible?: boolean;
	/** 显式入口（覆盖同源推导）。 */
	entryPath?: string;
	/** 显式追加给 daemon 子进程的环境（按**键名排序**后进键，书写顺序不影响去重）。 */
	daemonEnv?: Record<string, string>;
	/** 整个进程环境（daemon 子进程继承它）。 */
	env?: NodeJS.ProcessEnv;
}

/**
 * 去重键：**所有**决定"要起哪个 daemon"的输入都必须在里面。
 *
 * 键里没有任何凭证原文：`daemonEnv` 逐键值进键（它本来就只含开关类变量），`env` 只进摘要。
 */
export function inflightKey(socketPath: string, opts: InflightKeyInput): string {
	const env = opts.daemonEnv;
	const envKey =
		env === undefined
			? null
			: Object.keys(env)
					.sort()
					.map((k) => [k, env[k]] as const);
	return JSON.stringify([
		socketPath,
		opts.replaceIncompatible === true,
		opts.entryPath ?? null,
		envKey ?? null,
		opts.env === undefined ? null : envDigest(opts.env),
	]);
}

/** 整套环境变量的稳定摘要（键排序 ⇒ 同一组环境恒得同一个值）。 */
function envDigest(env: NodeJS.ProcessEnv): string {
	const entries = Object.keys(env)
		.sort()
		.map((key) => [key, env[key] ?? null] as const);
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}
