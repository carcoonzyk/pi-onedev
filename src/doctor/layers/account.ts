/**
 * 第 4 层：账号会话与凭证（pi-onedev#176；决议 #167 §4）。
 *
 * 只呈现**非秘密**事实：账号名 / server / 配置来源 / 凭证来源**类别** / 会话代际 /
 * me 缓存年龄 / 最近认证结果与刷新状态。凭证值、Authorization、vault 返回值与任何
 * 秘密指纹都不进入这里（脱敏的唯一出口在 report.ts）。
 *
 * 病因一律读 `cause.code`（CREDENTIAL_LOCKED / CREDENTIAL_MISSING / CREDENTIAL_UNAVAILABLE /
 * DAEMON_ENV_MISMATCH），绝不从文案里判定"是不是 vault 被锁"。
 */
import type { SessionView } from "../status-view.js";
import type { ProbeFact, RawItem } from "../types.js";
import { failureCodesOf, provenanceText } from "./provenance.js";

export interface AccountFacts {
	/** 本期解析到的账号（配置层失败时为 null；只含非秘密字段）。 */
	identity: {
		name: string;
		server: string;
		login: string;
		selection: string;
		credentialKind: "token" | "vaultKey";
	} | null;
	/** daemon 侧会话快照（`runtime.status` 不可用时为 null）。 */
	sessions: SessionView[] | null;
	statusError: { code: string | undefined; message: string } | null;
	/**
	 * 本次 doctor 的 me 探针（它自己会写下面的会话账本 ⇒ 报告必须标注取样来源）。
	 */
	probe: ProbeFact;
	/** 本次 me 调用的结构化失败（成功或未调用为 null）。 */
	meError: {
		code?: string;
		phase?: string;
		attempts?: number;
		status?: number;
		message: string;
	} | null;
	now: number;
}

function ageText(now: number, cachedAt: number | null): string {
	if (cachedAt === null) return "me 缓存=无（本代尚未取过身份）";
	const ageMs = Math.max(0, now - cachedAt);
	return `me 缓存年龄=${(ageMs / 1000).toFixed(1)}s`;
}

function authText(session: SessionView): string {
	const last = session.lastAuth;
	if (last === null) return "最近认证=无记录";
	if (last.ok) return "最近认证=成功";
	const parts = ["最近认证=失败", `code=${last.code ?? "?"}`, `phase=${last.phase ?? "?"}`];
	if (last.attempts !== undefined) parts.push(`attempts=${String(last.attempts)}`);
	return parts.join(" · ");
}

const CREDENTIAL_CODES = new Set([
	"CREDENTIAL_LOCKED",
	"CREDENTIAL_MISSING",
	"CREDENTIAL_UNAVAILABLE",
	"DAEMON_ENV_MISMATCH",
]);

function credentialHint(code: string | undefined): string {
	switch (code) {
		case "CREDENTIAL_LOCKED":
			return "解锁 pi-vault-rust 后重试（doctor 不会替你解锁，也不会缓存密钥）";
		case "CREDENTIAL_MISSING":
			return "配置里该账号既没有 token 也没有 vaultKey：补一个（chmod 600 后重试）";
		case "CREDENTIAL_UNAVAILABLE":
			return "检查 vaultKey 名字与 PI_VAULT_BIN（pi-vault-rust get <key> 能否返回密钥）";
		case "DAEMON_ENV_MISMATCH":
			return "env 账号与 daemon 启动环境不同源：让 daemon 退出后用同一份环境重启，或改用具名账号";
		default:
			return "看 [UDS 与 daemon]/[上游] 两段的病因码";
	}
}

export function accountItems(facts: AccountFacts): RawItem[] {
	const identity: RawItem =
		facts.identity === null
			? {
					id: "account.identity",
					status: "NOT_RUN",
					detail: "账号未解析（配置层失败，无身份可核对）",
					hint: "先修 [配置] 段",
				}
			: {
					id: "account.identity",
					status: "PASS",
					detail: `${facts.identity.name} @ ${facts.identity.server} · 选择=${facts.identity.selection} · 凭证来源=${facts.identity.credentialKind}（值不显示）`,
					hint: "",
				};

	let session: RawItem;
	if (facts.sessions === null) {
		session = {
			id: "account.session",
			status: "NOT_RUN",
			detail: `未取到 daemon 会话快照${facts.statusError === null ? "" : `（病因 ${facts.statusError.code ?? "?"}）`}`,
			hint: "daemon 运行状态不可读：先看 [UDS 与 daemon]",
		};
	} else if (facts.sessions.length === 0) {
		session = {
			id: "account.session",
			status: "NOT_RUN",
			detail: `daemon 侧尚无该账号会话${facts.meError === null ? "" : `（准入失败：${facts.meError.code ?? "?"}）`}`,
			hint: "首次使用或已显式失效；准入失败时按凭证病因码处理",
		};
	} else {
		const worst = facts.sessions.some((s) => s.lastAuth !== null && !s.lastAuth.ok);
		// 🔴 取样来源：这些字段是共享 daemon 会话账本，本次 me 探针会写它（W-2）。
		const provenance = provenanceText(facts.probe, failureCodesOf(facts.sessions));
		session = {
			id: "account.session",
			status: worst || facts.sessions.some((s) => s.closeFailures > 0) ? "WARN" : "PASS",
			detail: [
				facts.sessions
					.map(
						(s) =>
							`generation=${String(s.generation)}（已回收 ${String(s.retiredGenerations)} 代）· ${ageText(facts.now, s.meCachedAt)} · ${authText(s)}${s.closeFailures > 0 ? ` · 代际回收失败=${String(s.closeFailures)}` : ""}`
					)
					.join(" | "),
				provenance,
			]
				.filter((part) => part !== "")
				.join(" · "),
			hint: worst ? "最近一次认证失败：先看 [账号凭证] 与 [上游] 的病因码" : "",
		};
	}

	let credential: RawItem;
	const failure = facts.meError;
	if (facts.identity === null) {
		credential = {
			id: "account.credential",
			status: "NOT_RUN",
			detail: "账号未解析，无法判定凭证来源",
			hint: "先修 [配置] 段",
		};
	} else if (failure !== null && CREDENTIAL_CODES.has(failure.code ?? "")) {
		credential = {
			id: "account.credential",
			status: "FAIL",
			detail: `凭证解析失败 · 病因 ${failure.code ?? "?"}（phase=${failure.phase ?? "?"}, attempts=${String(failure.attempts ?? 0)}）`,
			hint: credentialHint(failure.code),
		};
	} else if (failure !== null && failure.status === 401) {
		credential = {
			id: "account.credential",
			status: "FAIL",
			detail: `凭证被上游拒绝（HTTP 401，来源 ${facts.identity.credentialKind}）`,
			hint: "换有效 token / vaultKey；已按会话单刷一次仍失败 ⇒ 不是瞬时问题",
		};
	} else if (failure !== null) {
		credential = {
			id: "account.credential",
			status: "NOT_RUN",
			detail: `未能验证凭证（上游阶段失败：${failure.code ?? "?"}）`,
			hint: "凭证未被判死；先修 [上游] 段的病因（网络/daemon/背压）再复检",
		};
	} else {
		credential = {
			id: "account.credential",
			status: "PASS",
			detail: `凭证来源 ${facts.identity.credentialKind} · 已通过上游认证（未显示任何凭证内容）`,
			hint: "",
		};
	}
	return [identity, session, credential];
}
