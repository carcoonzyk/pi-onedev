/**
 * Live E2E Guard Test（#41 → 订正 pi-onedev#43 → 去规模耦合 pi-onedev#44）：
 * 真实 OneDev 服务端上的**分页语义**。
 *
 * ---------------------------------------------------------------------------
 * 依赖前提（机器可判：违反时断言会点名"前提失效"，而不是伪装成分页缺陷）
 * ---------------------------------------------------------------------------
 * - 活体 OneDev 可达 + 有效凭据（`resolveAccount` / vault），否则整块 `describe.runIf` 跳过；
 * - 项目 `ai-proxy-sentinel` 存在，且票量 **> 2 整页（≥ 201）**：分批路径至少要翻一次页，
 *   否则"跨页互证"这件事根本无从观测（本文件第 ① 条断言负责点名这一前提）。
 *
 * ---------------------------------------------------------------------------
 * 默认**不**进入 `npm test`（pi-onedev#178，选项 A）
 * ---------------------------------------------------------------------------
 * 门禁必须确定：同一棵树连跑两次的结论必须一致。本文件对**本机真实 OneDev** 发请求，
 * 而服务端的**排序本身不稳定**：实测 `offset=0` 的单页窗口与分批路径第 1 页返回**同集合
 * 不同序**（`528,517,523,526…` vs `528,517,526,523…`），于是基线同棵树出现过 1/3 次红，
 * 而且红在“分页缺陷”的判词上——把环境抖动伪装成分页缺陷，正是门禁最不能有的形态。
 * 下面「CI / 离线口径」一节本来就写明本文件「只能在活体环境手动/本地跑」，只是当时没有
 * 可执行的开关把它隔开。
 *
 * 故加**显式开关**（只回答“跑不跑”，不回答“怎么判”）：
 *   PI_ONEDEV_LIVE=1 npx vitest run test/guards/pagination-live.guard.test.ts
 * 断言、阈值、互证逻辑**一条未改**；未设开关时连开头的连通性 probe 也不做（默认零网络）。
 *
 * ---------------------------------------------------------------------------
 * CI / 离线口径（pi-onedev#44 第二项）
 * ---------------------------------------------------------------------------
 * 本仓**有** CI（`.github/workflows/ci.yml` 跑 `npm run gate`），但 CI 里没有 OneDev 凭据
 * ⇒ 本文件的 `describe.runIf` 恒跳过 ⇒ **CI 侧对"真实服务端分页"零覆盖**（设计如此）。
 * 离线侧的**分批逻辑**不是没人管：`test/guards/pagination-decoupling.guard.test.ts` 用假
 * 服务端覆盖 `getPaged` 的续页/边界/空页语义，逐轮跑在 `test` 腿上。两者分工明确：
 *   - 离线守卫：分批**算法**（可 mock，进 CI）；
 *   - 本文件  ：真实服务端上两条独立代码路径（`getPaged` 分批 vs `offset` 单页窗口）
 *               **逐页逐项互证**（只能在活体环境手动/本地跑）。
 * 若将来要把"真实服务端互证"也搬进 CI，需要的是"离线可重放的服务端录制"，那是另一张票。
 *
 * ---------------------------------------------------------------------------
 * 为什么不再写死任何外盘数字（#44 的核心）
 * ---------------------------------------------------------------------------
 * 原实现把 `#3 → id 394` / `#101 → id 591` 钉成常量（#43 已拔）；#43 之后仍残留
 * `toHaveLength(PAGE * 2)` —— 它把"该项目 ≥ 200 票"重新钉成外盘常量：票量一变（或指到
 * 另一个项目）就**因数据而红**。
 *
 * 现口径：**写死的只有代码常量**（`PAGE = 100` 服务端单页上限、`LIMIT = 2 整页`），
 * 期望值一律从**已取回的数据集**推导（页数、页边界、每页非空、第二页首条必须前进），
 * 于是：
 *   - 规模性缺陷（`LIMIT` 改成非整页常量）→ 某次派发的 `count ≠ PAGE` ⇒ 红（②）；
 *   - 真缺陷（分批 `offset` 少算一页）→ 跨页重复 / 第二页首条未前进 ⇒ 红（③④⑤）；
 *   - 外盘票量增长 → 逐页互证依旧成立，**不会假红**（⑥ 的页数由数据集推导）。
 */
import { describe, expect, it } from "vitest";

const dist = new URL("../../dist/", import.meta.url).pathname;
const { DirectOneDevClient } = await import(`${dist}client.js`);
const { resolveAccount } = await import(`${dist}config.js`);
const { listIssuesDetailed } = await import(`${dist}issues.js`);
const { resolveCredential } = await import(`${dist}vault.js`);

/** 活体目标项目（本守卫的唯一外盘依赖，见文件头）。 */
const PROJECT = "ai-proxy-sentinel";
/** 服务端单页上限（代码常量：`RestConstants.MAX_PAGE_SIZE`，不是外盘数据）。 */
const PAGE = 100;
/** 本守卫固定抓 **2 整页**（代码常量）。改成非整页 ⇒ 分批请求里出现 `count ≠ PAGE` ⇒ 红。 */
const LIMIT = PAGE * 2;

/** 显式开关（pi-onedev#178）：只有 `PI_ONEDEV_LIVE=1` 才连真服务端并执行断言。 */
const LIVE = process.env.PI_ONEDEV_LIVE === "1";

let liveCli: InstanceType<typeof DirectOneDevClient> | null = null;

// 未开开关时连 probe 也不做：本文件默认**零网络**（否则仅 import 就会拖慢门禁，并且仍会
// 因为“可达但服务端抖”而给门禁引入不确定性）。
if (LIVE) {
	try {
		let acc = resolveAccount(undefined);
		if (acc.vaultKey && !acc.token) {
			const vaultToken = await resolveCredential(acc);
			acc = { ...acc, token: vaultToken };
		}
		const cli = new DirectOneDevClient(acc);
		// Quick connectivity probe
		await cli.get("/users/me");
		liveCli = cli;
	} catch {
		liveCli = null;
	}
}

interface IssueItem {
	id: number;
	number: number;
	title: string;
	state: string;
}

describe.runIf(LIVE && Boolean(liveCli))("Live E2E: Real OneDev Pagination (#41)", () => {
	it("分批路径每页满 PAGE、跨页无重复，且与 offset 单页窗口逐页逐项一致", async () => {
		if (!liveCli) return;
		const targetCli = liveCli;
		const calls: { path: string; query?: Record<string, unknown> }[] = [];
		const cli = Object.create(targetCli) as InstanceType<typeof DirectOneDevClient>;
		const origGet = targetCli.get.bind(targetCli);
		cli.get = (async (path: string, query?: Record<string, unknown>) => {
			calls.push({ path, query });
			return origGet(path, query);
		}) as typeof cli.get;

		const res = await listIssuesDetailed(cli, { project: PROJECT, limit: LIMIT });
		const issues = res.issues as IssueItem[];
		const total = issues.length;

		// ① 分批真的发生了（依赖前提：活体项目票量 > 1 整页）。这条钉的是"覆盖是否成立"，
		//    **不是**外盘票量：只要翻过一页就算成立，票量再长也不影响它。
		expect(
			calls.length,
			`只派发了 ${calls.length} 次请求：项目 ${PROJECT} 票量不足 2 整页，本守卫的依赖前提（见文件头「依赖前提」）已失效——这是环境问题，不是分页缺陷`
		).toBeGreaterThanOrEqual(2);

		// ② 每次派发都是满页请求、offset 严格按 i*PAGE 前进（全部由代码常量决定，与规模无关）。
		//    `LIMIT` 一旦不是整页常量，末次派发的 count 就会 ≠ PAGE ⇒ 这里红。
		for (const [i, c] of calls.entries()) {
			expect(
				c.query,
				`第 ${i + 1} 次派发必须恰为 offset=${i * PAGE} / count=${PAGE}`
			).toMatchObject({ offset: i * PAGE, count: PAGE });
		}

		// ③ 每页非空（防空集恒真：空页会让下面的互证退化成 [] === []）。
		for (let i = 0; i < calls.length; i += 1) {
			expect(
				issues.slice(i * PAGE, (i + 1) * PAGE).length,
				`第 ${i + 1} 页（offset=${i * PAGE}）为空`
			).toBeGreaterThan(0);
		}

		// ④ 语义谓词替代数量耦合：第二页首条必须**前进**（≠ 第一页首条）。
		//    分批 offset 少算一页时，第二页会重放第一页 ⇒ 首条相同 ⇒ 红。
		expect(
			issues[PAGE].number,
			`第二页首条与第一页首条同为 #${issues[PAGE].number}：翻页没有前进（分批 offset 算错）`
		).not.toBe(issues[0].number);

		// ⑤ 跨页无重复（重复 = 分批边界算错；与 ④ 互为独立判据，不靠数量）。
		const numbers = issues.map((i) => i.number);
		expect(
			new Set(numbers).size,
			`跨页出现重复工单号：${JSON.stringify(numbers.slice(0, 12))}…`
		).toBe(numbers.length);

		// ⑥ 两条独立代码路径逐页互证：页数从**已取回数据集**推导（不写死 2 页），
		//    故外盘票量增长不会假红，而任一页的错位都会点名该页。
		const plain = Object.create(targetCli) as InstanceType<typeof DirectOneDevClient>;
		for (let offset = 0; offset < total; offset += PAGE) {
			const window = await listIssuesDetailed(plain, { project: PROJECT, offset, limit: PAGE });
			expect(
				window.issues.length,
				`offset=${offset} 的单页窗口为空，交叉印证失去意义`
			).toBeGreaterThan(0);
			expect(
				window.issues.map((i: IssueItem) => i.number),
				`offset=${offset} 的单页窗口与分批路径第 ${offset / PAGE + 1} 页不一致`
			).toEqual(issues.slice(offset, offset + PAGE).map((i) => i.number));
		}
	});
});
