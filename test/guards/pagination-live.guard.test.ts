/**
 * Live E2E Guard Test (#41): Real OneDev instance pagination against ai-proxy-sentinel.
 *
 * Runs automatically when live credentials and server are reachable; skips gracefully otherwise.
 *
 * 断言口径订正（pi-onedev#43）：原实现把 `#3 → id 394` / `#101 → id 591` 钉成常量。
 * 那是写下当天的项目快照；该项目票数早已超过 200，`limit:200` 的窗口根本够不到 #3，
 * 于是守卫在**分批逻辑仍然正确**的情况下报红（实测：两页、offset 0/100、无重复，
 * 全部成立）。可变量不可钉成常量——现改为两条独立代码路径互证，见下方注释。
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
	it("fetches 2 transparent batch requests (offset 0/100) matching the offset-window path", async () => {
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

		// --- 分批契约（绝对值：这些是代码常量，不随外盘数据漂移）---
		const PAGE = 100;
		expect(res.issues).toHaveLength(PAGE * 2);
		expect(calls).toHaveLength(2);
		expect(calls[0].query).toMatchObject({ offset: 0, count: PAGE });
		expect(calls[1].query).toMatchObject({ offset: PAGE, count: PAGE });

		// --- 防空集恒真：页面非空且跨页无重复（重复 = 分批边界算错）---
		const numbers = res.issues.map((i: IssueItem) => i.number);
		expect(numbers.length).toBeGreaterThan(0);
		expect(new Set(numbers).size).toBe(numbers.length);

		// --- 交叉印证：分批路径 vs 单页窗口路径必须逐项一致 ---
		// 为什么不用钉死 `#3 / id=394 / #101 / id=591`：那是 #41 写下时
		// ai-proxy-sentinel 的快照值。该项目后来新增到 250+ 票，`limit:200`
		// 的窗口已经够不到 #3 ⇒ 守卫报的是**数据漂移**，不是分批逻辑坏了
		// （分批本身实测仍正确：两页、offset 0/100、无重复）。
		// 把可变量钉成常量，是"外盘数据一长大就假红"的典型自伤。
		// 改为**两条独立代码路径互证**：`getPaged` 分批 vs `offset` 单页窗口。
		// 断言强度不降反升（从两个快照 id 升到两页全量逐项相等）且与规模无关。
		// 单页 count 上限就是 100（服务端 RestConstants.MAX_PAGE_SIZE），
		// 所以"地面真相"只能按页取，取两次。
		const plain = Object.create(targetCli) as InstanceType<typeof OneDevClient>;
		for (const offset of [0, PAGE]) {
			const window = await listIssuesDetailed(plain, {
				project: "ai-proxy-sentinel",
				offset,
				limit: PAGE,
			});
			expect(
				window.issues.length,
				`offset=${offset} 的单页窗口为空，交叉印证失去意义`
			).toBeGreaterThan(0);
			expect(res.issues.slice(offset, offset + PAGE).map((i: IssueItem) => i.number)).toEqual(
				window.issues.map((i: IssueItem) => i.number)
			);
		}
	});
});
