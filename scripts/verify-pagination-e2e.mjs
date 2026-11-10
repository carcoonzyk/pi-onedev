/**
 * Live E2E verification (#41): Real OneDev client pagination across pages.
 *
 * Targets project `ai-proxy-sentinel` (has >= 101 issues).
 * Verifies:
 * 1. listIssuesDetailed with limit: 200 returns all issues (>= 101).
 * 2. Exactly ceil(total / 100) HTTP requests were dispatched (offset 0, offset 100, ...).
 * 3. Both boundary issues #3 (oldest) and #101 (newest) exist and are complete.
 * 4. Paged query with limit omitted (undefined) also cleanly fetches >= 101 issues.
 *
 * Usage:
 *   node scripts/verify-pagination-e2e.mjs
 */
import assert from "node:assert/strict";
import { DirectOneDevClient } from "../dist/client.js";
import { resolveAccount } from "../dist/config.js";
import { listIssuesDetailed } from "../dist/issues.js";
import { resolveCredential } from "../dist/vault.js";

async function makeLiveClient() {
	let acc = resolveAccount(undefined);
	if (acc.vaultKey && !acc.token) {
		const secret = await resolveCredential(acc);
		acc = { ...acc, token: secret };
	}
	return new DirectOneDevClient(acc);
}

console.log("=== Live Pagination E2E Verification (#41) ===");

const cli = await makeLiveClient();
const calls = [];
const origGet = cli.get.bind(cli);
cli.get = (path, query) => {
	calls.push({ path, query });
	return origGet(path, query);
};

// 1. Fetch with limit: 200
console.log("\n[Test 1] listIssuesDetailed(project='ai-proxy-sentinel', limit=200)...");
const res200 = await listIssuesDetailed(cli, {
	project: "ai-proxy-sentinel",
	limit: 200,
});

console.log(`✓ Fetched ${res200.issues.length} issues`);
assert.ok(res200.issues.length >= 101, `Expected at least 101 issues, got ${res200.issues.length}`);

// Verify calls made
console.log(`✓ Dispatched ${calls.length} HTTP requests:`);
for (const [idx, c] of calls.entries()) {
	console.log(`   Call ${idx + 1}: offset=${c.query?.offset}, count=${c.query?.count}`);
}
assert.equal(
	calls.length,
	Math.ceil(res200.issues.length / 100),
	"Expected HTTP requests dynamically matching batch count"
);
assert.equal(calls[0].query?.offset, 0, "Call 1 offset must be 0");
assert.equal(calls[0].query?.count, 100, "Call 1 count must be 100");
assert.equal(calls[1].query?.offset, 100, "Call 2 offset must be 100");
assert.equal(calls[1].query?.count, 100, "Call 2 count must be 100");

// Verify boundary issues
const numbers = new Set(res200.issues.map((i) => i.number));
assert.ok(numbers.has(3), "Expected issue #3 (oldest) to be present");
assert.ok(numbers.has(101), "Expected issue #101 (newest) to be present");

const issue3 = res200.issues.find((i) => i.number === 3);
const issue101 = res200.issues.find((i) => i.number === 101);

console.log(`✓ Issue #3 found: "${issue3?.title}" (id: ${issue3?.id}, state: ${issue3?.state})`);
console.log(
	`✓ Issue #101 found: "${issue101?.title}" (id: ${issue101?.id}, state: ${issue101?.state})`
);

assert.ok(issue3?.title, "Issue #3 title must be non-empty");
assert.ok(issue101?.title, "Issue #101 title must be non-empty");

// 2. Fetch with limit: undefined (omitted)
calls.length = 0;
console.log("\n[Test 2] listIssuesDetailed(project='ai-proxy-sentinel', limit=undefined)...");
const resDefault = await listIssuesDetailed(cli, {
	project: "ai-proxy-sentinel",
});
console.log(`✓ Fetched ${resDefault.issues.length} issues with omitted limit`);
assert.ok(
	resDefault.issues.length >= 101,
	`Expected at least 101 issues with omitted limit, got ${resDefault.issues.length}`
);
assert.equal(
	calls.length,
	Math.ceil(resDefault.issues.length / 100),
	"Expected HTTP requests for omitted limit dynamically matching batch count"
);

console.log("\n==============================================");
console.log("ALL E2E PAGINATION VERIFICATIONS PASSED (100%)");
console.log("==============================================");
