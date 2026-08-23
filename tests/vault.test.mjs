import assert from "node:assert/strict";
import { test } from "node:test";

const { resolveCredential } = await import("../dist/vault.js");

test("resolveCredential: plain token wins, fetcher untouched", async () => {
	let called = false;
	const v = await resolveCredential(
		{ name: "a", server: "https://x", token: "T", vaultKey: "k" },
		async () => {
			called = true;
			return "X";
		}
	);
	assert.equal(v, "T");
	assert.equal(called, false);
});

test("resolveCredential: vaultKey routes through fetcher", async () => {
	const v = await resolveCredential(
		{ name: "a", server: "https://x", token: "", vaultKey: "onedev:k" },
		(key) => Promise.resolve(`secret-for-${key}`)
	);
	assert.equal(v, "secret-for-onedev:k");
});

test("resolveCredential: neither token nor vaultKey throws", async () => {
	await assert.rejects(
		() => resolveCredential({ name: "a", server: "https://x", token: "" }, async () => "x"),
		/neither token nor vaultKey/
	);
});
