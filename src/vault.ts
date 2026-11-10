/**
 * pi-vault-rust bridge (v2).
 *
 * Credentials never touch disk here: the secret is fetched per-resolution via
 * the vault CLI (`pi-vault-rust get <key>`) and handed straight to the client,
 * which masks it in every error path (sanitizeCredential() —— 凭证没有长度地板，见
 * runtime/http-wire.ts 的 maskSecret).
 *
 * Fetcher is injectable so tests can stub the process boundary.
 *
 * pi-onedev#171：这里的失败全部带**结构化病因**（phase:"credential" +
 * CREDENTIAL_MISSING / CREDENTIAL_LOCKED / CREDENTIAL_UNAVAILABLE）。理由：这三条
 * 行动路线完全不同（补 token / 解锁 vault / 查 vaultKey），而旧的裸 message 只能靠人读文案。
 */
import { execFile } from "node:child_process";
import { OneDevError } from "./runtime/error.js";
import { credentialCause } from "./runtime/failure.js";
import { recordCredentialResolution } from "./runtime/metrics.js";
import type { ResolvedAccount } from "./types.js";

export type VaultFetcher = (key: string) => Promise<string>;

/**
 * vault 被锁时的 stderr 形态。
 *
 * 🔴 必须**窄**（pi-onedev#171 轮 2 / P2-3）：轮 1 的 `\block(?:ed)?\b|is locked|locked`
 * 末尾那个**裸 `locked`** 会命中文 `b`+`locked` 里的子串，把「策略拒绝写入 / 出网被拦」误判成
 * 「vault 被锁」。两条行动路线完全不同（解锁 vs 查策略/权限）：误判会让 doctor 指引用户去
 * 解锁一个根本没锁的 vault，而真正的病因（策略）被抹掉。
 *
 * 三条合法形态：
 *   ① 明确的 `is locked`；
 *   ② 同一行里先出 `vault` 再出 `lock`/`locked` 单词（`\block` 带**左**边界，
 *      所以 “blocked” 不算：它前面的字母 b 使 lock 左侧没有词边界）；
 *   ③ CLI 自己的错误码 `VAULT_LOCKED`。
 * 判不出就不猜——一律 UNAVAILABLE。
 */
const VAULT_LOCKED_RE = /\bis\s+locked\b|\bvault\b[^\n]{0,40}\block(?:ed)?\b|\bVAULT_LOCKED\b/i;

/**
 * stderr/message → 病因码（**纯函数**：唯一判据，生产与守卫用同一个）。
 * 拆出来是为了能用正负样本表钉住判据本身，而不是只能端到端"撞运气"。
 */
export function classifyVaultStderr(
	detail: string
): "CREDENTIAL_LOCKED" | "CREDENTIAL_UNAVAILABLE" {
	return VAULT_LOCKED_RE.test(detail) ? "CREDENTIAL_LOCKED" : "CREDENTIAL_UNAVAILABLE";
}

function defaultVaultFetcher(): VaultFetcher {
	const bin = process.env.PI_VAULT_BIN ?? "pi-vault-rust";
	return (key) =>
		new Promise((resolve, reject) => {
			execFile(bin, ["get", key], { timeout: 10_000 }, (err, stdout, stderr) => {
				if (err) {
					const detail = String(stderr || err.message).slice(0, 120);
					const message = `vault get "${key}" failed: ${detail}`;
					const code = classifyVaultStderr(detail);
					reject(
						new OneDevError(message, undefined, false, { cause: credentialCause(code, message) })
					);
					return;
				}
				const secret = stdout.trim();
				if (!secret) {
					const message = `vault key "${key}" returned an empty secret`;
					reject(
						new OneDevError(message, undefined, false, {
							cause: credentialCause("CREDENTIAL_UNAVAILABLE", message),
						})
					);
				} else resolve(secret);
			});
		});
}

/**
 * Credential precedence: plain `token` wins; otherwise fetch via `vaultKey`.
 * Throws when an account somehow carries neither (config validation guards this).
 */
export async function resolveCredential(
	account: ResolvedAccount,
	fetcher: VaultFetcher = defaultVaultFetcher()
): Promise<string> {
	if (account.token) return account.token;
	if (account.vaultKey) {
		const secret = await fetcher(account.vaultKey);
		// 🔴 真实解析点记账：只有真的经 pi-vault-rust 取了密钥才算一次
		// （token 账号走上面的 return，永远不经过这里 ⇒ credentialResolutions 恒 0）。
		recordCredentialResolution(account.server, account.login ?? account.name);
		return secret;
	}
	const message = `account "${account.name}" has neither token nor vaultKey`;
	throw new OneDevError(message, undefined, false, {
		cause: credentialCause("CREDENTIAL_MISSING", message),
	});
}
