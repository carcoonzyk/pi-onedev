/**
 * Unit tests for auth v1: config loading + account resolution.
 * SPEC 验收 3: config 加载、account 解析。
 * Runs against built dist/ (`npm run build` first).
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dist = new URL("../dist/", import.meta.url).pathname;
const { DEFAULT_CONFIG_PATH, ENV_ACCOUNT_NAME, loadConfig, resolveAccount } = await import(
	`${dist}config.js`
);

function tempConfig(body: unknown, mode = 0o600) {
	const dir = mkdtempSync(join(tmpdir(), "pi-onedev-test-"));
	const path = join(dir, "config.json");
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
	chmodSync(path, mode);
	return { dir, path };
}

const BASE_CFG = {
	defaultAccount: "carcoonzyk",
	accounts: {
		carcoonzyk: { server: "https://www.onedev.test", token: "tok-aaaaaaaaaa" },
		work: { server: "https://onedev.example.com", token: "tok-bbbbbbbbbb" },
	},
};

describe("loadConfig", () => {
	it("parses accounts + defaultAccount", () => {
		const { dir, path } = tempConfig(BASE_CFG);
		try {
			const { config, summary } = loadConfig({ configPath: path });
			expect(config.defaultAccount).toBe("carcoonzyk");
			expect([...summary.accounts].sort()).toEqual(["carcoonzyk", "work"]);
			expect(summary.defaultAccount).toBe("carcoonzyk");
			expect(path.startsWith(tmpdir())).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("warns when permissions are looser than 0600", () => {
		const { dir, path } = tempConfig(BASE_CFG, 0o644);
		try {
			const warnings: string[] = [];
			const { summary } = loadConfig({ configPath: path, warn: (m: string) => warnings.push(m) });
			expect(warnings.length).toBe(1);
			expect(warnings[0]).toMatch(/mode 644/);
			expect(warnings[0]).toMatch(/chmod 600/);
			expect(summary.warnings.length).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects invalid JSON with a clear message", () => {
		const { dir, path } = tempConfig("{not json");
		try {
			expect(() => loadConfig({ configPath: path })).toThrow(/cannot parse config file/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("vaultKey account loads (token+vaultKey coexist)", () => {
		const cfg = {
			defaultAccount: "v",
			accounts: { v: { server: "https://x.test", token: "t", vaultKey: "git:x::u" } },
		};
		const { dir, path } = tempConfig(cfg);
		try {
			const { summary } = loadConfig({ configPath: path });
			expect(summary.accounts).toEqual(["v"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("account without token and without vaultKey -> clear error", () => {
		const cfg = {
			defaultAccount: "v",
			accounts: { v: { server: "https://x.test" } },
		};
		const { dir, path } = tempConfig(cfg);
		try {
			expect(() => loadConfig({ configPath: path })).toThrow(/needs either "token" or "vaultKey"/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveAccount", () => {
	it("explicit param wins", () => {
		const { dir, path } = tempConfig(BASE_CFG);
		try {
			const acc = resolveAccount("work", { configPath: path });
			expect(acc.name).toBe("work");
			expect(acc.server).toBe("https://onedev.example.com");
			// trailing slash stripped
			const cfg2 = JSON.parse(JSON.stringify(BASE_CFG)) as typeof BASE_CFG;
			cfg2.accounts.work.server = "https://onedev.example.com/";
			const { dir: d2, path: p2 } = tempConfig(cfg2);
			try {
				expect(resolveAccount("work", { configPath: p2 }).server).toBe(
					"https://onedev.example.com"
				);
			} finally {
				rmSync(d2, { recursive: true, force: true });
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("unknown param lists available accounts", () => {
		const { dir, path } = tempConfig(BASE_CFG);
		try {
			let caught: Error | undefined;
			try {
				resolveAccount("nobody", { configPath: path });
			} catch (err) {
				caught = err as Error;
			}
			expect(caught).toBeDefined();
			expect(caught?.message).toMatch(/unknown account "nobody"/);
			expect(caught?.message).toMatch(/carcoonzyk, work|work, carcoonzyk/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("env override synthesizes 'env' account", () => {
		const { dir, path } = tempConfig(BASE_CFG);
		try {
			const acc = resolveAccount(undefined, {
				configPath: path,
				env: { PI_ONEDEV_TOKEN: "env-token-1234567890", PI_ONEDEV_SERVER: "https://env.test/" },
			});
			expect(acc.name).toBe(ENV_ACCOUNT_NAME);
			expect(acc.token).toBe("env-token-1234567890");
			expect(acc.server).toBe("https://env.test");
			// even an explicit "env"-named lookup falls through to env vars
			const acc2 = resolveAccount("env", {
				configPath: path,
				env: { PI_ONEDEV_TOKEN: "env-token-1234567890" },
			});
			expect(acc2.name).toBe("env");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("no config + no token -> actionable error; missing file path is the default", () => {
		expect(() => loadConfig({ configPath: "/nonexistent/pi-onedev/config.json", env: {} })).toThrow(
			/no config file .*PI_ONEDEV_TOKEN/
		);
		expect(DEFAULT_CONFIG_PATH.includes(join(".config", "pi-onedev", "config.json"))).toBe(true);
	});

	it("defaultAccount fallback when no param/env", () => {
		const { dir, path } = tempConfig(BASE_CFG);
		try {
			const acc = resolveAccount(undefined, { configPath: path, env: {} });
			expect(acc.name).toBe("carcoonzyk");
			expect(acc.server).toBe("https://www.onedev.test");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
