/**
 * 工单**工时面**（pi-onedev#65）：预估工时填报 + 实际消耗流水。
 *
 * ---------------------------------------------------------------------------
 * 一手端点事实（server-core，2026-10-26 本实例实测）
 * ---------------------------------------------------------------------------
 * 1. 预估工时 `POST /issues/{id}/own-estimated-time`：**裸 JSON 整数**（分钟）作实体体，
 *    带 `Issue schedule` 权限 + 订阅 + 项目 `timeTracking` 三道闸。
 * 2. 消耗工时 `POST /issue-works`：实体是 `IssueWork`，`@ManyToOne` 字段经
 *    `HibernateAnnotationIntrospector` 改名为 `issueId`/`userId`，实测可接受的体是
 *    `{issueId, userId, minutes, note}` **扁平 id**（不是嵌套对象；嵌套会 400
 *    `Unrecognized field "issue"`）。`date` 是 READ_ONLY ⇒ 时间由服务端打。
 * 3. 读流水 `GET /issues/{id}/works`：**不做**订阅检查（只要 canAccessIssue +
 *    canAccessTimeTracking），所以"读得到、写不了"是这类实例的常态。
 *
 * 上述 2/1 在无订阅实例上会回 **406**（`An active subscription is required` /
 * `Time tracking needs to be enabled`）。406 不是"失败"，是**能力缺口**：由
 * ./capability.ts 判成 `{ok:false, diagnosis:"unavailable", missing:[...]}`。
 */

import { type OneDevClient, OneDevError } from "./client.js";
import { translateError } from "./errors.js";
import { issueOpBrief, resolveIssue } from "./issues.js";

interface WorkLogEntry {
	id: number;
	minutes: number;
	note: string | null;
	date: string | null;
	userId: number | null;
}

/** 服务端 `IssueWork` wire（只声明我们真正读的字段）。 */
interface WireWork {
	id?: number;
	minutes?: number;
	note?: string | null;
	date?: string | null;
	userId?: number;
}

export interface ListWorksResult {
	ref: string;
	number: number;
	id: number;
	totalCount: number;
	/** 汇总分钟数（服务端逐条之和，客户端算，避免依赖未暴露的聚合字段）。 */
	totalMinutes: number;
	works: WorkLogEntry[];
}

function briefWork(wire: WireWork): WorkLogEntry {
	return {
		id: typeof wire.id === "number" ? wire.id : 0,
		minutes: typeof wire.minutes === "number" ? wire.minutes : 0,
		note: typeof wire.note === "string" ? wire.note : null,
		date: typeof wire.date === "string" ? wire.date : null,
		userId: typeof wire.userId === "number" ? wire.userId : null,
	};
}

/** 分钟数入参校验（正整数；`allowZero` 仅用于"清空预估"语境）。 */
function assertMinuteCount(raw: unknown, opts: { allowZero: boolean; field: string }): number {
	const max = 60 * 24 * 366;
	if (typeof raw !== "number" || !Number.isInteger(raw))
		throw validation(
			`${opts.field} 必须是整数分钟（实际 ${JSON.stringify(raw)}）`,
			"minutes 单位是**分钟**（不是小时、不是小数）；例如 90 表示 1.5 小时"
		);
	if (raw < 0 || (!opts.allowZero && raw === 0))
		throw validation(
			`${opts.field} 必须是${opts.allowZero ? " >=0 " : " >0 "}的整数（实际 ${raw}）`,
			opts.allowZero
				? "0 表示清空预估工时；要填正数请给 >0 的整数"
				: '记录消耗工时的 minutes 必须 >0；只想看已有流水请用 worklogAction:"list"'
		);
	if (raw > max)
		throw validation(
			`${opts.field} 超出合理上限 ${max} 分钟（实际 ${raw}）`,
			"请确认单位是分钟；单条流水上限按一年分钟数设护栏"
		);
	return raw;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** `GET /issues/{id}/works` → 归一流水（服务端无分页，一次性回全量）。 */
export async function listIssueWorks(
	cli: OneDevClient,
	params: { ref: string; defaultProject?: string }
): Promise<ListWorksResult> {
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		const raw = await cli.get<WireWork[]>(`/issues/${wire.id}/works`);
		const works = (Array.isArray(raw) ? raw : []).map(briefWork);
		return {
			ref: op.ref,
			number: op.number,
			id: op.id ?? wire.id,
			totalCount: works.length,
			totalMinutes: works.reduce((sum, w) => sum + w.minutes, 0),
			works,
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

export interface LogWorkParams {
	ref: string;
	/** 本次消耗分钟数（>0 的整数）。 */
	minutes: number;
	note?: string;
	defaultProject?: string;
}

export interface LogWorkResult {
	ref: string;
	number: number;
	id: number;
	work: WorkLogEntry;
}

/**
 * `POST /issue-works` → 填一条消耗流水（`userId` 恒为当前登录账号）。
 *
 * 为什么不走 `/tod/log-work`：那条通道只收 **整数小时**（`spentHours * 60`），
 * 90 分钟这类真实工时会被迫四舍五入。本端点收**分钟**，精度由调用方决定。
 */
export async function logIssueWork(
	cli: OneDevClient,
	params: LogWorkParams
): Promise<LogWorkResult> {
	// 入参校验在任何 HTTP 之前（非法分钟数 ⇒ 零请求，尤其不能先打 users/me）
	const minutes = assertMinuteCount(params.minutes, { allowZero: false, field: "minutes" });
	try {
		const me = await cli.me();
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		const note = params.note?.trim();
		const body: Record<string, unknown> = {
			issueId: wire.id,
			userId: me.id,
			minutes,
			...(note ? { note } : {}),
		};
		const created = await cli.post("/issue-works", body);
		return {
			ref: op.ref,
			number: op.number,
			id: op.id ?? wire.id,
			work: {
				id: typeof created === "number" ? created : Number(created) || 0,
				minutes,
				note: note ?? null,
				// date 是 READ_ONLY，由服务端打；这里不编造时间
				date: null,
				userId: me.id,
			},
		};
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}

export interface EstimateResult {
	ref: string;
	number: number;
	id: number;
	minutes: number;
}

/** `POST /issues/{id}/own-estimated-time` → 覆写预估工时（0 = 清空）。 */
export async function setOwnEstimatedTime(
	cli: OneDevClient,
	params: { ref: string; minutes: number; defaultProject?: string }
): Promise<EstimateResult> {
	const minutes = assertMinuteCount(params.minutes, { allowZero: true, field: "estimatedMinutes" });
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		// 服务端参数是 `int minutes` ⇒ 实体体必须是**裸 JSON 数字**（不是 {"minutes":N}）
		await cli.post(`/issues/${wire.id}/own-estimated-time`, minutes);
		return { ref: op.ref, number: op.number, id: op.id ?? wire.id, minutes };
	} catch (err) {
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}
