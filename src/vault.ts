/**
 * pi-vault-rust bridge (v2).
 *
 * Credentials never touch disk here: the secret is fetched per-resolution via
 * the vault CLI (`pi-vault-rust get <key>`) and handed straight to the client,
 * which masks it in every error path (see sanitize()).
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

/** vault 被锁时的 stderr 形态（判不出就不猜：一律 UNAVAILABLE）。 */
const VAULT_LOCKED_RE = /\block(?:ed)?\b|is locked|locked/i;

function defaultVaultFetcher(): VaultFetcher {
	const bin = process.env.PI_VAULT_BIN ?? "pi-vault-rust";
	return (key) =>
		new Promise((resolve, reject) => {
			execFile(bin, ["get", key], { timeout: 10_000 }, (err, stdout, stderr) => {
				if (err) {
					const detail = String(stderr || err.message).slice(0, 120);
					const message = `vault get "${key}" failed: ${detail}`;
					const code = VAULT_LOCKED_RE.test(detail)
						? "CREDENTIAL_LOCKED"
						: "CREDENTIAL_UNAVAILABLE";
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
