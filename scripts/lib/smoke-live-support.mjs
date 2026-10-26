/**
 * `smoke-live` 的**断言骨架与主体推导**（pi-onedev#114）。
 *
 * 拆出来的唯一理由：`scripts/smoke-live.mjs` 是全量轴的集合点，把「怎么记一条轴 / 怎么从数据
 * 推导主体」留在主文件里会让它越过 500 行缓冲线。这里只放**与 CLI 无关**的纯工具，主文件负责
 * 参数、前置拒绝、退出码。判据没有第二份：所有轴（`scripts/lib/smoke-live-axes.mjs`）与主文件
 * 都吃这里的同一份实现。
 */

/**
 * 探针票标题前缀。
 *
 * 🔴 **只做标记，永不做删除键**（2026-10-26 事故）：首版拿它做项目级扫描后删掉扫到的票，
 * 从而删除了一个并行验收会话的证据 `pi-onedev#117`。它现在只有两个合法用途：
 * ① 人读得懂「这是探针」；② 收尾时**报告**项目里还有哪些 `PROBE-` 票（`SMOKE NOTE`，
 * 不判红、不处置）。删除白名单只有 `ctx.created` 里的 id。
 */
export const PROBE_PREFIX = "PROBE-";

/**
 * 本轮 run token：**进程内唯一且可复现打印**，形如 `mvov2x4z-1a2b3c`（time36 + pid36）。
 * 探针标题写成 `PROBE-<token>-<purpose>`，于是「本轮残留」可以被精确检索，
 * 而别人的 `PROBE-` 票与外来探针都不会落入这个 token 的域。
 */
export function makeRunToken(now = Date.now(), pid = process.pid) {
	return `${now.toString(36)}-${pid.toString(36)}`;
}

/** 详情字段的安全渲染：对象走 JSON，其余走 String；**渲染失败不得吞掉断言**。 */
function detailOf(detail) {
	if (detail === undefined || detail === null) return "";
	if (typeof detail === "string") return detail;
	try {
		return JSON.stringify(detail);
	} catch {
		return String(detail);
	}
}

/** 错误摘要：截断 + 去换行（凭据面：client 已 mask，这里再收一次口子）。 */
export function errorText(err) {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * 轴收集器。`record` 恒不抛错 —— 一条轴失败绝不能让后面的轴消失
 * （否则「某能力整个坏了」会退化成「没有断言要跑」的假绿）。
 */
export function createReport() {
	/** @type {{name: string, ok: boolean, detail: string}[]} */
	const axes = [];
	return {
		axes,
		record(name, ok, detail) {
			axes.push({ name, ok: Boolean(ok), detail: detailOf(detail) });
			return Boolean(ok);
		},
		get failed() {
			return axes.filter((a) => !a.ok);
		},
	};
}

/** 地图身份字段/成员（pi-onedev#155：`Type` 是唯一承载，标题不参与；旧标签字段已退役）。 */
const MAP_TYPE_FIELD = "Type";
const MAP_TYPE_MEMBER = "map";

/**
 * 跑一条轴：`fn` 收到本轴的 `record(ok, detail)`。任何异常都落成**该轴的 FAIL**，
 * 绝不中断后续轴（一条轴炸掉不等于其余能力不用验）。
 */
export async function axis(report, name, fn) {
	const record = (ok, detail) => report.record(name, ok, detail);
	try {
		await fn(record);
	} catch (err) {
		record(false, `异常：${errorText(err)}`);
	}
}

/**
 * 残留检索：`needle` 由调用方给定。
 *   - 传**本轮 token** ⇒ 判据用（只统计自己的）；
 *   - 传 {@link PROBE_PREFIX} ⇒ **仅供报告**（别人的票绝不能让我们红，更不能被我们删）。
 */
export async function probeResidue(dist, cli, project, needle, qv) {
	const query = `"Title" contains ${qv(needle)}`;
	return dist.listIssuesDetailed(cli, { project, query, limit: 100 });
}

/** 由 DSL 推一个**含该类 link 边**的主体票（`why` 进报错文案，便于判断是前提失效还是缺陷）。 */
export async function deriveLinkSubject(dist, cli, project, linkName, why) {
	const qv = dist.qv;
	const rows = await dist.listIssuesDetailed(cli, {
		project,
		query: `any ${qv(linkName)} matching ("Project" is ${qv(project)})`,
		limit: 5,
	});
	if (rows.returned === 0)
		throw new Error(`前提失效：项目 ${project} 里没有任何票带 ${linkName} 边（${why}）`);
	return `${project}#${rows.issues[0].number}`;
}

/**
 * 地图主体推导：项目内 `"Type" is "map"` 的非终态票里，**子票最多**的那张
 * （子票数由 `get` 的 `sub_issues_summary.total` 给出，与 `get_sub_issues` 是两条独立代码路径）。
 *
 * pi-onedev#155：判据是**字段**（`Type` 的成员 `map`），不是标题前缀——旧实现按
 * `[wayfinder:map]` 标题找地图，在真地图项目上直接 `REFUSED[NO_MAP]`（真地图标题里没有那个标记）。
 */
export async function pickMap(dist, cli, project, stateConfig) {
	const qv = dist.qv;
	const maps = await dist.listIssuesDetailed(cli, {
		project,
		state: stateConfig.reopenState,
		query: `${qv(MAP_TYPE_FIELD)} is ${qv(MAP_TYPE_MEMBER)}`,
		limit: 100,
	});
	if (maps.returned === 0)
		throw new Error(
			`项目 ${project} 里没有 ${MAP_TYPE_FIELD} 含 ${MAP_TYPE_MEMBER} 的 ${stateConfig.reopenState} 工单：本 smoke 的主体（地图）无从确定`
		);
	let best = null;
	for (const row of maps.issues) {
		const ref = `${project}#${row.number}`;
		const wire = JSON.parse(
			await dist.issueRead(cli, { ref, method: "get", closedStates: stateConfig.closedStates })
		);
		const total = wire.sub_issues_summary?.total ?? 0;
		if (best === null || total > best.total || (total === best.total && row.number < best.number))
			best = { ref, number: row.number, total };
	}
	return best;
}

/** 评论窗口主体推导：首页里 `commentCount` 最大的票（数据自证，不写死任何 id）。 */
export async function pickCommentSubject(dist, cli, project) {
	const page = await dist.listIssuesDetailed(cli, { project, limit: 100 });
	let best = null;
	for (const row of page.issues) {
		const count = Number(row.commentCount ?? 0);
		if (best === null || count > best.count || (count === best.count && row.number < best.number))
			best = { number: row.number, count };
	}
	if (best === null) throw new Error(`项目 ${project} 里没有任何工单（评论窗口无从选择）`);
	return { ref: `${project}#${best.number}`, number: best.number, count: best.count };
}
