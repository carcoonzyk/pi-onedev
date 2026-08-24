/** resolveCredential 的选择逻辑：plain token 优先，vaultKey 走 fetcher。 */
import { describe, expect, it } from "vitest";

const { resolveCredential } = await import("../dist/vault.js");

describe("resolveCredential", () => {
	it("plain token wins, fetcher untouched", async () => {
		let called = false;
		const v = await resolveCredential(
			{ name: "a", server: "https://x", token: "T", vaultKey: "k" },
			async () => {
				called = true;
				return "X";
			}
		);
		expect(v).toBe("T");
		expect(called).toBe(false);
	});

	it("vaultKey routes through fetcher", async () => {
		const v = await resolveCredential(
			{ name: "a", server: "https://x", token: "", vaultKey: "onedev:k" },
			(key) => Promise.resolve(`secret-for-${key}`)
		);
		expect(v).toBe("secret-for-onedev:k");
	});

	it("neither token nor vaultKey throws", async () => {
		await expect(
			resolveCredential({ name: "a", server: "https://x", token: "" }, async () => "x")
		).rejects.toThrow(/neither token nor vaultKey/);
	});
});
