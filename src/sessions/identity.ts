/**
 * 会话身份与代际指纹（pi-onedev#173；决议 #167 §1/§2）。
 *
 * 两层键，职责不同，**不能合成一个**：
 *   - `accountScopeKey`（protocol/account.ts）：**选择范围**（配置来源 + selection）。同一个人
 *     在同一个配置文件里选同一个账号 ⇒ 永远同一个 scope，跨代际稳定。
 *   - `identityFingerprint`：**身份内容**（server / login / 凭证来源 / **凭证材料指纹**）。
 *     它一变，就是新一代（换 server、换 login、改 token 内容、换 vaultKey）。
 *
 * 🔴 为什么必须包含凭证材料指纹：`accountSessionKey` 里的 credential 只有 `kind`（token 永不
 * 上线），于是"同一个 token 账号换了一把 token"在旧键下**完全不可见**——用户改了配置却继续
 * 用旧凭证，直到 401。把 **sha256(token)** 放进指纹即可发现，而指纹本身不可逆、不落盘、
 * 不出现在任何对外字段里（只作为内存里的 Map 键）。
 *
 * 🔴 为什么不用 mtime/尺寸：本票明确禁止（`echo` 同长度改写、容器内 mtime 粗粒度、git checkout
 * 都会让 mtime 说话不算数）。指纹只由**实际读取到的内容**算出。
 */
import { createHash } from "node:crypto";
import type { AccountDescriptor } from "../protocol/messages.js";

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 凭证材料指纹：token ⇒ sha256；vault ⇒ 只记 vaultKey 名字（值不在配置里，被动失效）。 */
export function credentialMaterialFingerprint(account: {
	token?: string;
	vaultKey?: string;
}): string {
	if (typeof account.token === "string" && account.token.length > 0)
		return `token:${sha256Hex(account.token)}`;
	if (typeof account.vaultKey === "string" && account.vaultKey.length > 0)
		return `vault:${account.vaultKey}`;
	return "none";
}

export function identityFingerprint(
	descriptor: AccountDescriptor,
	credentialMaterial: string
): string {
	const canonical = JSON.stringify([
		descriptor.configPath,
		descriptor.selection.kind,
		descriptor.selection.accountName,
		descriptor.server,
		descriptor.login,
		descriptor.credential.kind,
		descriptor.credential.vaultKey ?? "",
		// env 材料指纹（决议 #167 §1「env 会话指纹包含相关环境变量」）：两把不同的 env
		// token 必须落在不同代际上，而不是"同一个账号换了个凭证却看不出来"。
		descriptor.envMaterial ?? "",
		credentialMaterial,
	]);
	return `id_${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

// `me` 的结果信封（MeCallFacts / meEnvelope / readMeEnvelope）住在 protocol/me-result.ts：
// 它是**线上形状**，daemon handler 生产、UDS 客户端消费，两边必须 import 同一份。
