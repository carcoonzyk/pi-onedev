/**
 * 规范化账号描述与会话键（pi-onedev#172 接线位；决议 #167）。
 *
 * 描述了"这个会话是谁"的**全部非秘密事实**：配置来源、账号选择上下文、server、login、
 * 凭证来源（token / vaultKey 名字）。凭证值永不出现——这既是 UDS 字段纪律，也是
 * "不可只传不可伪造引用"的实现口径：daemon 每次都用描述重新校验配置。
 *
 * 会话键 = sha256(规范化数组) 的前 16 hex：不可逆、不含 token，供 daemon 派生内部会话、
 * 供 doctor 展示"当前是哪一代"。任何身份字段变化都会换键 ⇒ 换代（决议 #167）。
 */
import { createHash } from "node:crypto";
import type { ResolvedAccount } from "../types.js";
import type {
	AccountCredential,
	AccountDescriptor,
	AccountSelection,
	AccountSelectionKind,
} from "./messages.js";

export interface DescribeAccountContext {
	/** 实际读取的配置文件绝对路径（配置来源是身份的一部分）。 */
	configPath: string;
	/** 账号选择上下文（显式 account > env 覆盖 > 默认账号）。 */
	selection: { kind: "explicit" | "env" | "default"; accountName?: string };
}

export function describeAccount(
	account: ResolvedAccount,
	ctx: DescribeAccountContext
): AccountDescriptor {
	// env 合成的账号（name === "env"）无论调用方怎么传都是 env 上下文：来源即身份。
	const kind: AccountSelectionKind = account.name === "env" ? "env" : ctx.selection.kind;
	const selection: AccountSelection = {
		kind,
		accountName: ctx.selection.accountName ?? account.name,
	};
	const credential: AccountCredential =
		account.vaultKey === undefined
			? { kind: "token" }
			: { kind: "vaultKey", vaultKey: account.vaultKey };
	return {
		configPath: ctx.configPath,
		selection,
		server: account.server,
		login: account.login ?? account.name,
		credential,
	};
}

/**
 * **选择范围**键（pi-onedev#173）：配置来源 + selection，跨代际稳定。
 *
 * 为什么不直接用 `accountSessionKey` 当注册表键：那个键把身份字段也算进去，于是"改 token /
 * 改 server"会变成**另一个键**——世代替换看起来像"新账号出现、旧账号从未清理"，而决议 #167
 * 要的是"同一个 scope 的代际递增"。两层键各管一件事：scope 稳定、fingerprint 换代。
 */
export function accountScopeKey(descriptor: AccountDescriptor): string {
	const canonical = JSON.stringify([
		descriptor.configPath,
		descriptor.selection.kind,
		descriptor.selection.accountName,
	]);
	return `scope_${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

export function accountSessionKey(descriptor: AccountDescriptor): string {
	const canonical = JSON.stringify([
		descriptor.configPath,
		descriptor.selection.kind,
		descriptor.selection.accountName,
		descriptor.server,
		descriptor.login,
		descriptor.credential.kind,
		descriptor.credential.vaultKey ?? "",
	]);
	return `acct_${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}
