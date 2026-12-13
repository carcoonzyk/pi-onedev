/**
 * Config loading + account resolution (SPEC "认证 v1").
 *
 * Contract:
 * - Config file: `~/.config/pi-onedev/config.json`, permission must be 0600
 *   (checked on load; a warning is emitted when it is more permissive).
 * - Env override: `PI_ONEDEV_TOKEN` (+ optional `PI_ONEDEV_SERVER`) synthesizes
 *   a temporary account named `env`; it wins over the config default when set.
 * - Multi-account: every tool takes an optional `account` parameter; missing →
 *   `defaultAccount`. Unknown account names produce an error listing the
 *   available accounts.
 * - `accounts[*].vaultKey` is wired to pi-vault-rust (R3 #10): an account needs
 *   token OR vaultKey (validated here); the secret is fetched at call time via
 *   `pi-vault-rust get <key>` in src/vault.ts — never persisted by this plugin.
 * - Tokens are sent via HTTP Basic (password position).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OneDevError } from "./runtime/error.js";
import { configInvalidCause } from "./runtime/failure.js";
import type { AccountCfg, ConfigSummary, RawConfig, ResolvedAccount } from "./types.js";

export const DEFAULT_CONFIG_PATH = join(homedir(), ".config", "pi-onedev", "config.json");
export const ENV_ACCOUNT_NAME = "env";

/**
 * config 阶段错误的**唯一**构造入口（pi-onedev#171 轮 3 / W-3）。
 *
 * 🔴 为何不是裸 `Error`：裸 Error 在工具层信封里恒为 `code:"UNKNOWN"`、`cause` 为空，
 * 于是 W6 doctor 分不出「配置文件写坏了」（行动：改配置）与「网络不通」（行动：查网络）——
 * 两条完全相反的行动路线被映射到同一个码上。本函数统一挂
 * `configInvalidCause(message)` ⇒ `{code:"CONFIG_INVALID", phase:"config", attempts:0}`
 * （零网络，attempts 必须 0），message 逐字透传（用户可见文案是契约的一部分）。
 *
 * 生产者清点与变异靶点见 `test/guards/config-stage-cause.guard.test.ts`。
 */
function configError(message: string): OneDevError {
	return new OneDevError(message, undefined, false, { cause: configInvalidCause(message) });
}

// ---------------------------------------------------------------------------
// vNext wayfinder state config: closedStates / reopenState
// ---------------------------------------------------------------------------

/** Terminal state names treated as "closed" by onedev_frontier + close. */
export const DEFAULT_CLOSED_STATES = ["Closed"];
/** Target state name for reopen. */
export const DEFAULT_REOPEN_STATE = "Open";

export interface StateConfig {
	closedStates: string[];
	reopenState: string;
	/**
	 * 状态别名表（pi-onedev#156）：别名 → 实例真名，键大小写不敏感。
	 * 例：`{"inProgress": "In Progress", "inReview": "In Review"}`。
	 * 解析实现是纯函数（`src/issues/state-target.ts`）；本文件只负责**读与校验**。
	 */
	stateAliases: Record<string, string>;
}

/**
 * Read closedStates/reopenState from the raw config with defaults applied and
 * validated (vNext). Throws with an actionable message on invalid shapes so
 * misconfiguration fails fast instead of silently matching nothing.
 */
export function readStateConfig(raw: RawConfig | null | undefined): StateConfig {
	let closedStates = DEFAULT_CLOSED_STATES;
	if (raw?.closedStates !== undefined) {
		const cs = raw.closedStates;
		const valid =
			Array.isArray(cs) &&
			cs.length > 0 &&
			cs.every((s) => typeof s === "string" && s.trim().length > 0);
		if (!valid)
			throw configError(
				'pi-onedev: config "closedStates" must be a non-empty array of non-empty strings (e.g. ["Closed", "Discarded"])'
			);
		closedStates = cs.map((s) => s.trim());
	}
	let reopenState = DEFAULT_REOPEN_STATE;
	if (raw?.reopenState !== undefined) {
		if (typeof raw.reopenState !== "string" || raw.reopenState.trim().length === 0)
			throw configError('pi-onedev: config "reopenState" must be a non-empty string (e.g. "Open")');
		reopenState = raw.reopenState.trim();
	}
	const stateAliases = readStateAliases(raw?.states);
	return { closedStates, reopenState, stateAliases };
}

/**
 * `states` 别名表（pi-onedev#156）——形状非法一律 fail-fast。
 *
 * 静默容忍的代价在这里特别高：别名表被读成 `{}` 时，`targetState:"inProgress"` 会**原样透传**
 * 到服务端变成一次 406（看起来像"实例不支持"），而真相是配置写错了。故形状错误在
 * `loadConfig` 阶段就炸，并点名正确形状。
 */
function readStateAliases(raw: unknown): Record<string, string> {
	if (raw === undefined) return {};
	const isPlainObject = raw !== null && typeof raw === "object" && !Array.isArray(raw);
	const entries = isPlainObject ? Object.entries(raw as Record<string, unknown>) : [];
	const valid =
		isPlainObject &&
		entries.every(
			([alias, state]) =>
				alias.trim().length > 0 && typeof state === "string" && state.trim().length > 0
		);
	if (!valid)
		throw configError(
			'pi-onedev: config "states" must be an object of alias → non-empty state name, e.g. {"inProgress": "In Progress"}'
		);
	return Object.fromEntries(
		entries.map(([alias, state]) => [alias.trim(), (state as string).trim()])
	);
}

export interface LoadOptions {
	/** Override config file location (tests). Defaults to env PI_ONEDEV_CONFIG_FILE or ~/.config/pi-onedev/config.json */
	configPath?: string;
	/** Environment source (tests). Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** Warn sink (defaults to console.warn). */
	warn?: (msg: string) => void;
}

function configPathFrom(opts: LoadOptions): string {
	const env = opts.env ?? process.env;
	if (opts.configPath) return opts.configPath;
	const envPath = env.PI_ONEDEV_CONFIG_FILE;
	if (envPath) return envPath;
	return DEFAULT_CONFIG_PATH;
}

/** Check the config file mode; warn (not fail) when group/other can read it. */
export function checkFileMode(path: string, warn: (msg: string) => void): void {
	try {
		const mode = statSync(path).mode & 0o777;
		if ((mode & 0o077) !== 0)
			warn(
				`pi-onedev: config file ${path} has mode ${mode.toString(8)}; expected 0600 (owner-only). Fix with: chmod 600 ${path}`
			);
	} catch {
		// stat failure is reported by the caller's read error path
	}
}

/**
 * 读 + 解析 + 校验一份配置文件，**所有**失败都收敛到同一个 `pi-onedev: cannot parse
 * config file <path>: <inner>` 包装（文案与轮 2 逐字相同，只多了病因）。
 *
 * 四类失败共用一条路径是有意的：对用户而言它们都是「配置写坏了，去改配置」，
 * 而不是四种不同的故障（因此共用一个 `CONFIG_INVALID/config` 病因）。
 */
function readConfigFile(path: string): RawConfig {
	const wrap = (msg: string) => configError(`pi-onedev: cannot parse config file ${path}: ${msg}`);
	let parsed: RawConfig;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8")) as RawConfig;
	} catch (err) {
		throw wrap(err instanceof Error ? err.message : String(err));
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw wrap("top-level JSON must be an object");
	try {
		for (const [name, acc] of Object.entries(parsed.accounts ?? {})) validateAccount(name, acc);
		readStateConfig(parsed); // fail fast on invalid closedStates/reopenState/states
	} catch (err) {
		// 形状类错误统一裹上“哪份文件”的上下文（文案与轮 2 逐字相同），病因仍是 config 阶段。
		throw wrap(err instanceof Error ? err.message : String(err));
	}
	return parsed;
}

/**
 * Load and validate the config file. Returns the raw parsed config plus
 * warnings. Throws with a clear message when missing/unreadable/invalid —
 * except when only env auth is available (see resolveAccount).
 */
export function loadConfig(opts: LoadOptions = {}): {
	config: RawConfig | null;
	summary: ConfigSummary;
} {
	const warn = opts.warn ?? ((m: string) => console.warn(m));
	const env = opts.env ?? process.env;
	const path = configPathFrom(opts);
	const warnings: string[] = [];
	/** Record into the summary AND surface to the caller's sink. */
	const recordWarning = (m: string) => {
		warnings.push(m);
		warn(m);
	};

	let raw: RawConfig | null = null;
	if (existsSync(path)) {
		checkFileMode(path, recordWarning);
		raw = readConfigFile(path);
	} else if (!env.PI_ONEDEV_TOKEN) {
		throw configError(
			`pi-onedev: no config file at ${path} and no PI_ONEDEV_TOKEN set. Create the config (chmod 600) or export PI_ONEDEV_TOKEN.`
		);
	}

	const accounts = Object.keys(raw?.accounts ?? {});
	const defaultAccount = env.PI_ONEDEV_TOKEN ? ENV_ACCOUNT_NAME : (raw?.defaultAccount ?? null);

	return {
		config: raw,
		summary: { configPath: path, defaultAccount, accounts, warnings },
	};
}

function validateAccount(name: string, acc: AccountCfg | undefined): void {
	if (!acc || typeof acc !== "object") throw configError(`account "${name}" must be an object`);
	const hasToken = typeof acc.token === "string" && acc.token.length > 0;
	const hasVault = typeof acc.vaultKey === "string" && acc.vaultKey.length > 0;
	if (!hasToken && !hasVault)
		throw configError(`account "${name}" needs either "token" or "vaultKey"`);
	if (typeof acc.server !== "string" || acc.server.length === 0)
		throw configError(`account "${name}" is missing "server"`);
}

/**
 * Resolve which account a tool call should use.
 *
 * Precedence: explicit `account` param > env override (`PI_ONEDEV_TOKEN`,
 * synthetic account "env") > `defaultAccount` from config.
 */
export function resolveAccount(
	accountParam: string | undefined,
	opts: LoadOptions = {}
): ResolvedAccount {
	const env = opts.env ?? process.env;
	const { config } = loadConfig(opts);

	// 1. explicit param
	if (accountParam && accountParam !== ENV_ACCOUNT_NAME) {
		const acc = config?.accounts?.[accountParam];
		if (!acc) {
			const known = Object.keys(config?.accounts ?? {});
			const hint = known.length > 0 ? known.join(", ") : "<none configured>";
			throw configError(
				`pi-onedev: unknown account "${accountParam}". Available accounts: ${hint}`
			);
		}
		return {
			name: accountParam,
			server: stripTrailingSlash(acc.server),
			token: acc.token ?? "",
			vaultKey: acc.vaultKey,
		};
	}

	// 2. env override (also covers account === "env")
	if (env.PI_ONEDEV_TOKEN) {
		return {
			name: ENV_ACCOUNT_NAME,
			server: stripTrailingSlash(
				env.PI_ONEDEV_SERVER ??
					config?.accounts?.[config.defaultAccount ?? ""]?.server ??
					guessServerFromTokenUsage()
			),
			token: env.PI_ONEDEV_TOKEN,
			login: env.PI_ONEDEV_USER || undefined,
		};
	}

	// 3. default account
	const defName = config?.defaultAccount;
	if (defName) {
		const acc = config?.accounts?.[defName];
		if (acc)
			return {
				name: defName,
				server: stripTrailingSlash(acc.server),
				token: acc.token ?? "",
				vaultKey: acc.vaultKey,
			};
	}

	const known = Object.keys(config?.accounts ?? {});
	throw configError(
		`pi-onedev: no account resolved (no "account" param, no PI_ONEDEV_TOKEN, no defaultAccount). Available accounts: ${known.length > 0 ? known.join(", ") : "<none>"}`
	);
}

function guessServerFromTokenUsage(): string {
	// No server from env or default account's entry; leave empty — client will error clearly.
	return "";
}

function stripTrailingSlash(s: string): string {
	return s.endsWith("/") && s.length > 1 ? s.slice(0, -1) : s;
}
