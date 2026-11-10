#!/usr/bin/env node
/**
 * Live smoke —— 对**真 OneDev 实例**验「无旁路可用」（pi-onedev#114）。
 *
 * 地图 `#84` 收口前，一次性脚本 `/mnt/tmp/w84-live-smoke.mjs` 对真实例跑了 8 条断言全绿，
 * 但它在 `/mnt/tmp`（会被清理）。地图的终点判据是「agent 不必想旁路」，而**判据需要可重放
 * 的证据**，不能是一次性截图。本文件就是那份证据的可执行形态：`npm run smoke:live`。
 *
 * ---------------------------------------------------------------------------
 * 硬约束（每条都对应一次真实教训）
 * ---------------------------------------------------------------------------
 * ① **凭据只走 vault 通道**（与 `test/guards/pagination-live.guard.test.ts` 同一条路：
 *    `resolveAccount` + `resolveCredential`），且**任何输出都不打印 secret**
 *    （错误摘要经 `errorText()` 截断；client 自己也会 mask）。
 * ② **脏 `dist` 拒绝运行**（`#111` 的 `STALE_DIST` 语义，逻辑从
 *    `scripts/gen-tool-surface-golden.mjs` 的 `preflight()` **复用**，不复制一份）：
 *    用旧 build 验新代码是最隐蔽的假绿。
 * ③ **禁止接进 `gate.sh`**（`#111` 轴④同理）：它要真服务端 + vault，CI 里必然 flaky，
 *    且凭据面不该出现在自动门禁腿里。故本脚本**不进任何门禁腿**，只在人工/评审时手跑。
 * ④ **写操作只有「建探针票 + 立即删除」**，且 `try/finally` 保证失败也清理；删除**只认自己建的 id**
 *    （`ctx.created` 白名单 + `deleted ⊆ created` 不得式）。探针标题带本轮 **run token**
 *    （`PROBE-<token>-<purpose>`），残留轴也只统计这个 token —— 别人的 `PROBE-` 票既不让我们
 *    红，也绝不被我们碰（按前缀广播删除的事故见 `scripts/lib/smoke-live-axes.mjs` 末尾记录）。
 * ⑤ **不硬编码外盘数据**（`#44` 的教训）：没有「评论 id == 5973」「descLen == 11547」
 *    这类值。一切期望值要么从**已取回的数据集**推导（首条 id == 全量列表最大 id；
 *    子票数 == 同票 `sub_issues_summary.total`），要么是**代码常量**
 *    （`MINIMAL_KEYS` / `PROBE_PREFIX` / 服务端单页上限）。主体（被测项目/地图）也由数据
 *    推导：地图 = 项目里 `"Type" is "map"` 且子票最多的那张（`#155` 把地图身份定为
 *    **字段** `Type` 的成员 `map`，标题不参与）；评论窗口主体 = 首页里 `commentCount` 最大者。
 *
 * ---------------------------------------------------------------------------
 * 退出码契约（票面验收轴 2）
 * ---------------------------------------------------------------------------
 *   0 = 全部轴 PASS（含「删完回读 404」「PROBE- 零残留」）
 *   1 = 有轴 FAIL（逐条点名；含探针清理失败）
 *   2 = **前置拒绝**：dist 缺失/落后、无凭据、实例不可达、项目不存在、项目里没有开放地图、
 *       参数误用。拒绝时打印 `SMOKE: REFUSED[<CODE>] —— <message>`，**一个断言都不跑**。
 *
 * ---------------------------------------------------------------------------
 * 负控（票面验收轴 3/4，人工实测口径）
 * ---------------------------------------------------------------------------
 * A) 弄旧 dist（`touch src/index.ts` 后直接跑）⇒ `REFUSED[STALE_DIST]` + exit 2；
 * B) `--project no-such-project` ⇒ `REFUSED[UNKNOWN_PROJECT]` 并**点名项目**（不 panic）；
 * C) 探针票不清理（人为跳过 finally）⇒ 下一次运行的前置残留轴 + 收尾零残留轴同时点名。
 *
 * ---------------------------------------------------------------------------
 * 不覆盖（票面「不覆盖」节）
 * ---------------------------------------------------------------------------
 * - 不测工具注册面（那是 `test/guards/tool-surface-golden.guard.test.ts` 的活）；本脚本测的是
 *   **库层对真服务端的行为**。
 * - 不做任何实例配置写入（`#113` 已裁定走人工 checklist）。
 *
 * 用法：`npm run smoke:live`（= `node scripts/smoke-live.mjs`）｜`--project <path>` 换被测项目
 *      ｜`--help`。
 */
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preflight } from "./gen-tool-surface-golden.mjs";
import { runAxes } from "./lib/smoke-live-axes.mjs";
import {
	PROBE_PREFIX,
	createReport,
	errorText,
	makeRunToken,
	pickMap,
} from "./lib/smoke-live-support.mjs";

export { PROBE_PREFIX };

/** 本仓根（`--root` 类夹具不适用：本脚本只跑自己仓的 dist）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 退出码契约（票面验收轴 2）——字面量只在这里出现一次。 */
export const EXIT = Object.freeze({ pass: 0, fail: 1, refused: 2 });

/**
 * 从 `#111` 的 `preflight()` 里只取 **dist 新鲜度**两条：
 * `NO_BUILD`（没有编译产物）与 `STALE_DIST`（产物落后于 `src/`）。
 *
 * 为什么丢掉 `DIRTY_TREE`：`gen:golden` 写的是**基线文件**，脏树会把半成品当基线（故必须拒）；
 * 本脚本**不写仓内任何文件**，脏树不会让任何一条「服务端行为」断言失真 —— 拿它当拒绝理由
 * 只会逼出 `git stash` 这种与判据无关的动作。判据逻辑仍然只有一份（`preflight`），
 * 这里只做**适用范围**筛选，不是复制实现。
 */
export function distBlockers({ root = REPO_ROOT } = {}) {
	const keep = new Set(["NO_BUILD", "STALE_DIST"]);
	return preflight({ root }).blockers.filter((b) => keep.has(b.code));
}

/** 唯一的用法错误类型：与「轴 FAIL」区分开，直接映射到 exit 2。 */
export class UsageError extends Error {}

const USAGE = "用法：node scripts/smoke-live.mjs [--project <path>] [--help]";

/** 极简参数解析（未知参数**响亮报错**，不静默忽略）。 */
export function parseArgs(argv) {
	const opts = { project: "pi-onedev", help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			opts.help = true;
		} else if (arg === "--project") {
			const value = argv[i + 1];
			if (value === undefined) throw new UsageError(`${arg} 缺少取值`);
			opts.project = value;
			i += 1;
		} else {
			throw new UsageError(`未知参数 ${arg}`);
		}
	}
	return opts;
}

/** 前置拒绝的统一出口（exit 2）：一行机器可读的 `REFUSED[<CODE>]` + 人读原因。 */
export function refuse(code, message) {
	console.error(`SMOKE: REFUSED[${code}] —— ${message}`);
	console.error("SMOKE: REFUSED —— 前置不满足，未执行任何断言（见票面「退出码契约」）");
	return EXIT.refused;
}

/** 动态 import **编译产物**（与 `pagination-live` 守卫同一条路：跑 dist，不跑 src）。 */
async function loadDist() {
	const load = (rel) => import(new URL(`../dist/${rel}`, import.meta.url).href);
	const [
		client,
		config,
		vault,
		projects,
		readOps,
		ready,
		links,
		comments,
		query,
		create,
		projection,
		format,
	] = await Promise.all([
		load("client.js"),
		load("config.js"),
		load("vault.js"),
		load("projects.js"),
		load("issues/read-ops.js"),
		load("ready.js"),
		load("link-views.js"),
		load("comments.js"),
		load("issues/query.js"),
		load("issues/create.js"),
		load("issues/project.js"),
		load("format.js"),
	]);
	return {
		DirectOneDevClient: client.DirectOneDevClient,
		resolveAccount: config.resolveAccount,
		loadConfig: config.loadConfig,
		readStateConfig: config.readStateConfig,
		resolveCredential: vault.resolveCredential,
		resolveProject: projects.resolveProject,
		issueRead: readOps.issueRead,
		readyIssues: ready.readyIssues,
		listLinks: links.listLinks,
		listComments: comments.listComments,
		listIssuesDetailed: query.listIssuesDetailed,
		createIssue: create.createIssue,
		MINIMAL_KEYS: projection.MINIMAL_KEYS,
		qv: format.qv,
	};
}

async function main(argv) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		console.error(`SMOKE: USAGE —— ${errorText(err)}`);
		console.error(USAGE);
		return EXIT.refused;
	}
	if (opts.help) {
		console.log(USAGE);
		return EXIT.pass;
	}

	// ① 脏 dist 拒绝（#111 语义）：用旧 build 验新代码是最隐蔽的假绿。
	const blockers = distBlockers();
	if (blockers.length > 0)
		return refuse(blockers[0].code, blockers.map((b) => b.message).join("；"));

	const dist = await loadDist();

	// 本轮 run token（进程内唯一）：探针标题 = `PROBE-<token>-<purpose>`。
	// 打印出来是为了**可复现**：看到残留票号就能反推是哪一轮留下的。
	const runToken = makeRunToken();

	// ② 凭据 / 连通性 / 项目：全是零断言的拒绝面（绝不打印 secret）。
	let account;
	try {
		account = dist.resolveAccount(undefined);
		if (account.vaultKey && !account.token)
			account = { ...account, token: await dist.resolveCredential(account) };
	} catch (err) {
		return refuse("NO_CREDENTIAL", errorText(err));
	}
	const cli = new dist.DirectOneDevClient(account);
	try {
		await cli.get("/users/me");
	} catch (err) {
		const status = err?.status;
		return refuse(
			status === 401 || status === 403 ? "AUTH" : "UNREACHABLE",
			`${account.server}：${errorText(err)}`
		);
	}
	let project;
	try {
		project = await dist.resolveProject(cli, opts.project);
	} catch (err) {
		return refuse(
			"UNKNOWN_PROJECT",
			`项目 ${JSON.stringify(opts.project)} 无法解析：${errorText(err)}`
		);
	}
	console.log(
		`SMOKE: target server=${account.server} account=${account.name} project=${project.path} run-id=${runToken}`
	);

	const stateConfig = dist.readStateConfig(dist.loadConfig().config);
	let map;
	try {
		map = await pickMap(dist, cli, project.path, stateConfig);
	} catch (err) {
		return refuse("NO_MAP", errorText(err));
	}

	// HTTP 往返计数器（验收轴 6：`ready` 恒 1 次请求靠**计数**证明，不靠读代码）。
	const counter = { calls: 0 };
	const originalGet = cli.get.bind(cli);
	cli.get = (...args) => {
		counter.calls += 1;
		return originalGet(...args);
	};

	// 写面审计：`created` 是删除的**唯一**白名单，`deleted` 是本进程实际删过的 id 集。
	// 两者在 `runAxes` 末尾断言不得式 `deleted ⊆ created` —— 把「按标题前缀删」
	// 从结构上禁掉（而不是靠“写代码时小心一点”）。
	const created = new Set();
	const deleted = new Set();
	const originalDel = cli.del.bind(cli);
	cli.del = (path, ...rest) => {
		const m = /^\/issues\/(\d+)$/.exec(String(path));
		if (m) deleted.add(Number(m[1]));
		return originalDel(path, ...rest);
	};

	const report = createReport();
	const ctx = {
		dist,
		cli,
		report,
		project: project.path,
		projectId: project.id,
		map,
		stateConfig,
		counter,
		runToken,
		created,
		deleted,
	};
	try {
		await runAxes(ctx);
	} catch (err) {
		report.record("axes", false, `异常：${errorText(err)}`);
	}

	for (const a of report.axes)
		console.log(`SMOKE ${a.ok ? "PASS" : "FAIL"} ${a.name}${a.detail ? ` —— ${a.detail}` : ""}`);
	const passed = report.axes.length - report.failed.length;
	if (report.axes.length === 0) {
		console.error("SMOKE: HAS RED —— 一条断言都没跑（防空集恒真）");
		return EXIT.fail;
	}
	if (report.failed.length === 0) {
		console.log(`SMOKE: PASS (${passed}/${report.axes.length})`);
		return EXIT.pass;
	}
	console.error(
		`SMOKE: HAS RED (${passed}/${report.axes.length}) ${report.failed.length} 条轴失败`
	);
	return EXIT.fail;
}

// CLI 只在被直接执行时跑（import 本文件取 `PROBE_PREFIX` 等常量不得触发进程退出）。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await main(process.argv.slice(2));
}
