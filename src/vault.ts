/**
 * pi-vault-rust bridge (v2).
 *
 * Credentials never touch disk here: the secret is fetched per-resolution via
 * the vault CLI (`pi-vault-rust get <key>`) and handed straight to the client,
 * which masks it in every error path (see sanitize()).
 *
 * Fetcher is injectable so tests can stub the process boundary.
 */
import { execFile } from "node:child_process";
import { OneDevError } from "./client.js";
import type { ResolvedAccount } from "./types.js";

export type VaultFetcher = (key: string) => Promise<string>;

export function defaultVaultFetcher(): VaultFetcher {
	const bin = process.env.PI_VAULT_BIN ?? "pi-vault-rust";
	return (key) =>
		new Promise((resolve, reject) => {
			execFile(bin, ["get", key], { timeout: 10_000 }, (err, stdout, stderr) => {
				if (err) {
					reject(
						new OneDevError(
							`vault get "${key}" failed: ${String(stderr || err.message).slice(0, 120)}`,
						),
					);
					return;
				}
				const secret = stdout.trim();
				if (!secret) reject(new OneDevError(`vault key "${key}" returned an empty secret`));
				else resolve(secret);
			});
		});
}

/**
 * Credential precedence: plain `token` wins; otherwise fetch via `vaultKey`.
 * Throws when an account somehow carries neither (config validation guards this).
 */
export async function resolveCredential(
	account: ResolvedAccount,
	fetcher: VaultFetcher = defaultVaultFetcher(),
): Promise<string> {
	if (account.token) return account.token;
	if (account.vaultKey) return fetcher(account.vaultKey);
	throw new OneDevError(`account "${account.name}" has neither token nor vaultKey`);
}
