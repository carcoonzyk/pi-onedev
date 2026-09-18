/**
 * Live E2E Guard Test (#41): Real OneDev instance pagination against ai-proxy-sentinel (101 issues).
 *
 * Runs automatically when live credentials and server are reachable; skips gracefully otherwise.
 */
import { describe, expect, it } from "vitest";

const dist = new URL("../../dist/", import.meta.url).pathname;
const { OneDevClient } = await import(`${dist}client.js`);
const { resolveAccount } = await import(`${dist}config.js`);
const { listIssuesDetailed } = await import(`${dist}issues.js`);
const { resolveCredential } = await import(`${dist}vault.js`);

let liveCli: InstanceType<typeof OneDevClient> | null = null;

try {
	let acc = resolveAccount(undefined);
	if (acc.vaultKey && !acc.token) {
		const secret = await resolveCredential(acc);
		acc = { ...acc, token: secret };
	}
	const cli = new OneDevClient(acc);
	// Quick connectivity probe
	await cli.get("/users/me");
	liveCli = cli;
} catch {
	liveCli = null;
}

interface IssueItem {
	id: number;
	number: number;
	title: string;
	state: string;
}

describe.runIf(Boolean(liveCli))("Live E2E: Real OneDev Pagination (#41)", () => {
	it("fetches all 101 issues from ai-proxy-sentinel via 2 transparent batch requests", async () => {
		if (!liveCli) return;
		const targetCli = liveCli;
		const calls: { path: string; query?: Record<string, unknown> }[] = [];
		const cli = Object.create(targetCli) as InstanceType<typeof OneDevClient>;
		const origGet = targetCli.get.bind(targetCli);
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			return origGet(path, query);
		}) as typeof cli.get;

		const res = await listIssuesDetailed(cli, {
			project: "ai-proxy-sentinel",
			limit: 200,
		});

		expect(res.issues.length).toBeGreaterThanOrEqual(101);
		expect(calls).toHaveLength(2);
		expect(calls[0].query).toMatchObject({ offset: 0, count: 100 });
		expect(calls[1].query).toMatchObject({ offset: 100, count: 100 });

		const issues = res.issues as IssueItem[];
		const numbers = new Set(issues.map((i: IssueItem) => i.number));
		expect(numbers.has(3)).toBe(true);
		expect(numbers.has(101)).toBe(true);

		const issue3 = issues.find((i: IssueItem) => i.number === 3);
		const issue101 = issues.find((i: IssueItem) => i.number === 101);

		expect(issue3?.title).toBeTruthy();
		expect(issue101?.title).toBeTruthy();
		expect(issue3?.id).toBe(394);
		expect(issue101?.id).toBe(591);
	});
});
