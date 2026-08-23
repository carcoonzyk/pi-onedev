/**
 * onedev_context ops: whoami / health / config — connectivity self-check.
 * No token material ever leaves this module (server URL + account name only).
 */

import type { OneDevClient } from "./client.js";
import { loadConfig, resolveAccount } from "./config.js";
import type { User } from "./types.js";

export interface WhoAmI {
	account: string;
	server: string;
	user: User;
}

export async function whoami(cli: OneDevClient): Promise<WhoAmI> {
	return { account: cli.accountName, server: cli.server, user: await cli.me() };
}

export type Health =
	| { ok: true; account: string; server: string; user: string }
	| { ok: false; account: string; server: string; error: string };

export async function health(cli: OneDevClient): Promise<Health> {
	try {
		const me = await cli.me();
		return { ok: true, account: cli.accountName, server: cli.server, user: me.name };
	} catch (err) {
		return {
			ok: false,
			account: cli.accountName,
			server: cli.server,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface ConfigReport {
	resolvedAccount: string;
	server: string;
	configPath: string;
	defaultAccount: string | null;
	accounts: string[];
	warnings: string[];
}

/** Resolved config view (no tokens). */
export function configReport(accountParam?: string, opts = process.env): ConfigReport {
	const acc = resolveAccount(accountParam, { env: opts });
	const loaded = loadConfig({ env: opts });
	return {
		resolvedAccount: acc.name,
		server: acc.server,
		configPath: loaded.summary.configPath,
		defaultAccount: loaded.summary.defaultAccount,
		accounts: loaded.summary.accounts,
		warnings: [...loaded.summary.warnings],
	};
}
