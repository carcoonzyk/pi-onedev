/**
 * Unit tests for auth v1: config loading + account resolution.
 * SPEC 验收 3: config 加载、account 解析.
 * Runs against built dist/ (`npm run build` first).
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dist = new URL("../dist/", import.meta.url).pathname;
const { DEFAULT_CONFIG_PATH, ENV_ACCOUNT_NAME, loadConfig, resolveAccount } = await import(
	`${dist}config.js`
);

function tempConfig(body, mode = 0o600) {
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

test("loadConfig parses accounts + defaultAccount", () => {
	const { dir, path } = tempConfig(BASE_CFG);
	try {
		const { config, summary } = loadConfig({ configPath: path });
		assert.equal(config.defaultAccount, "carcoonzyk");
		assert.deepEqual(summary.accounts.sort(), ["carcoonzyk", "work"]);
		assert.equal(summary.defaultAccount, "carcoonzyk");
		assert.equal(path.startsWith(tmpdir()), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig warns when permissions are looser than 0600", () => {
	const { dir, path } = tempConfig(BASE_CFG, 0o644);
	try {
		const warnings = [];
		const { summary } = loadConfig({ configPath: path, warn: (m) => warnings.push(m) });
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /mode 644/);
		assert.match(warnings[0], /chmod 600/);
		assert.equal(summary.warnings.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig rejects invalid JSON with a clear message", () => {
	const { dir, path } = tempConfig("{not json");
	try {
		assert.throws(() => loadConfig({ configPath: path }), /cannot parse config file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("vaultKey account loads (token+vaultKey coexist)", () => {
	const cfg = {
		defaultAccount: "v",
		accounts: { v: { server: "https://x.test", token: "t", vaultKey: "git:x::u" } },
	};
	const { dir, path } = tempConfig(cfg);
	try {
		const { summary } = loadConfig({ configPath: path });
		assert.deepEqual(summary.accounts, ["v"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("account without token and without vaultKey -> clear error", () => {
	const cfg = {
		defaultAccount: "v",
		accounts: { v: { server: "https://x.test" } },
	};
	const { dir, path } = tempConfig(cfg);
	try {
		assert.throws(() => loadConfig({ configPath: path }), /needs either "token" or "vaultKey"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveAccount: explicit param wins", () => {
	const { dir, path } = tempConfig(BASE_CFG);
	try {
		const acc = resolveAccount("work", { configPath: path });
		assert.equal(acc.name, "work");
		assert.equal(acc.server, "https://onedev.example.com");
		// trailing slash stripped
		const cfg2 = JSON.parse(JSON.stringify(BASE_CFG));
		cfg2.accounts.work.server = "https://onedev.example.com/";
		const { dir: d2, path: p2 } = tempConfig(cfg2);
		try {
			assert.equal(resolveAccount("work", { configPath: p2 }).server, "https://onedev.example.com");
		} finally {
			rmSync(d2, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveAccount: unknown param lists available accounts", () => {
	const { dir, path } = tempConfig(BASE_CFG);
	try {
		assert.throws(
			() => resolveAccount("nobody", { configPath: path }),
			(err) => {
				assert.match(err.message, /unknown account "nobody"/);
				assert.match(err.message, /carcoonzyk, work|work, carcoonzyk/);
				return true;
			}
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveAccount: env override synthesizes 'env' account", () => {
	const { dir, path } = tempConfig(BASE_CFG);
	try {
		const acc = resolveAccount(undefined, {
			configPath: path,
			env: { PI_ONEDEV_TOKEN: "env-token-1234567890", PI_ONEDEV_SERVER: "https://env.test/" },
		});
		assert.equal(acc.name, ENV_ACCOUNT_NAME);
		assert.equal(acc.token, "env-token-1234567890");
		assert.equal(acc.server, "https://env.test");
		// even an explicit "env"-named lookup falls through to env vars
		const acc2 = resolveAccount("env", {
			configPath: path,
			env: { PI_ONEDEV_TOKEN: "env-token-1234567890" },
		});
		assert.equal(acc2.name, "env");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveAccount: no config + no token -> actionable error; missing file path is the default", () => {
	assert.throws(
		() => loadConfig({ configPath: "/nonexistent/pi-onedev/config.json", env: {} }),
		/no config file .*PI_ONEDEV_TOKEN/
	);
	assert.ok(DEFAULT_CONFIG_PATH.includes(join(".config", "pi-onedev", "config.json")));
});

test("resolveAccount: defaultAccount fallback when no param/env", () => {
	const { dir, path } = tempConfig(BASE_CFG);
	try {
		const acc = resolveAccount(undefined, { configPath: path, env: {} });
		assert.equal(acc.name, "carcoonzyk");
		assert.equal(acc.server, "https://www.onedev.test");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
