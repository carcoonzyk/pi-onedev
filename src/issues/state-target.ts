/**
 * 状态**目标解析**面：`update({targetState})` / `claim({start:true})` 的唯一解析入口
 * （pi-onedev#156 从 `./transition.ts` 抽出——那里已经 300+ 行，纯函数不该继续往里堆）。
 *
 * 本文件全部是**纯函数 + 零 HTTP**。这不是洁癖，是三条不变式的定位要求：任何一条校验
 * 只要跑到"解析引用"之后，就已经花掉了请求，而"被拒绝的调用不该留下半截现场"必须可断言
 * （`test/guards/state-transition-target.guard.test.ts` 的 T4/T5 断言 `requests` 为空）。
 *
 * ## 三条不变式
 * 1. **别名解析**：config `states` 别名表先查（**键与输入都大小写不敏感**），命中 ⇒ 映射真名；
 *    未命中 ⇒ **原样透传**，让服务端说话（406 的 hint 再列候选）。真名不做猜测性改写。
 * 2. **closed 守卫**：`targetState` **不得**指向 `closedStates` 内任何状态 ⇒ 零 HTTP VALIDATION，
 *    并指路 `close`。理由不是洁癖：`closeIssue` 是**唯一**挂 Map Guard 的路径，多开一个关单
 *    入口就等于给「防误关父地图」留了一条绕过口（pi-onedev#153/#155 的守护逻辑只在 close 里）。
 * 3. **候选构造**：406 时候选态 = 别名表取值 + `closedStates` + `reopenState`。**不再掺 stock
 *    四态**（Open/Closed/Released/Discarded）：本实例的真名是 `In Progress`/`In Review`，
 *    stock 名单与它完全对不上，掺进去只是让 agent 拿着错名字重试。
 *
 * ## 为什么 start 的目标态也在 config 里
 * `claim({start:true})` 切的目标是 `states.inProgress` 的**值**。把 `In Progress` 硬编码进 src
 * 会让"实例自定义状态名"这条本来就存在的自由度失效（ticket §6 明确不做）。故别名缺失 ⇒
 * 零 HTTP VALIDATION 点名该配置键，而不是偷偷用一个内置常量。
 */

import { OneDevError } from "../client.js";
import type { StateConfig } from "../config.js";

/** 别名表键：`claim({start:true})` 读取的那一条。 */
export const START_ALIAS_KEY = "inProgress";

/** 比较用的归一化（状态名与别名键都按它对齐；大小写与首尾空白不参与语义）。 */
function norm(value: string): string {
	return value.trim().toLowerCase();
}

/** 别名表索引（键大小写不敏感）。后出现的同义键覆盖先出现的——配置里写两遍是配置问题，不是解析问题。 */
function aliasIndex(aliases: Record<string, string>): Map<string, string> {
	const index = new Map<string, string>();
	for (const [alias, state] of Object.entries(aliases ?? {})) {
		const key = norm(alias);
		if (key.length > 0) index.set(key, state.trim());
	}
	return index;
}

/**
 * 别名 → 真名。命中别名表 ⇒ 真名；未命中 ⇒ **原样透传**（只有空白被 trim）。
 * 空串是"我什么都没说清楚"，响亮拒绝（零 HTTP），不当成"当前态"或某个默认目标。
 */
export function resolveStateAlias(raw: string, aliases: Record<string, string>): string {
	const name = typeof raw === "string" ? raw.trim() : "";
	if (name.length === 0)
		throw new OneDevError(
			"targetState 不能是空字符串：没有目标态就没有可执行的流转（未发出任何请求）",
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: "给真名（如 In Review）或 config states 里的别名（如 inReview）",
			}
		);
	return aliasIndex(aliases).get(norm(name)) ?? name;
}

/** 该状态名是否属于 `closedStates`（大小写不敏感）。 */
export function isClosedTarget(state: string, closedStates: readonly string[]): boolean {
	const target = norm(state);
	if (target.length === 0) return false;
	return closedStates.some((s) => norm(s) === target);
}

/**
 * constraint 1：目标态**不得**指向 `closedStates` 内任何状态。
 * 关单唯一入口是 `close`（批量 + Map Guard）。这里是零 HTTP 拦截，提示直接指向 close。
 */
export function assertNotClosedTarget(state: string, closedStates: readonly string[]): void {
	if (!isClosedTarget(state, closedStates)) return;
	throw new OneDevError(
		`targetState「${state}」是 closedStates 内的终态：关单入口只允许 close，不走 update（未发出任何请求）`,
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: `改用 onedev_issue({action:"close", refs:["<ref>"]})（批量 + 内置 Map Guard：父级地图不会被服务端工作流连带关闭；真要关地图须显式 closeMap:true）。closedStates = ${closedStates.join("、")}`,
		}
	);
}

/** 大小写不敏感去重（保留首次出现的原文与顺序），丢弃空串与非字符串。唯一去重实现。 */
export function dedupeStateNames(names: readonly unknown[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of names) {
		if (typeof raw !== "string") continue;
		const name = raw.trim();
		if (name.length === 0) continue;
		const key = norm(name);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(name);
	}
	return out;
}

/**
 * 406 候选态：别名表取值 + `closedStates` + `reopenState`，大小写不敏感去重、顺序稳定。
 *
 * 顺序**是契约**：别名表（配置里出现的次序）→ closedStates → reopenState。这条链就是
 * 「本实例真的有哪些状态名」的唯一可离线推导来源（REST 无非 admin 的状态名查询端点，
 * `GET /settings/issue` 要管理员权限）。
 */
export function stateCandidatesFrom(cfg: {
	stateAliases?: Record<string, string>;
	closedStates: readonly string[];
	reopenState: string;
}): string[] {
	return dedupeStateNames([
		...Object.values(cfg.stateAliases ?? {}),
		...cfg.closedStates,
		cfg.reopenState,
	]);
}

/**
 * `update({targetState})` 的唯一解析入口：别名 → 真名，再做 closed 守卫。
 * 只有**解析后的真名**才会进入 HTTP 体（别名决不落到 wire 上）。
 */
export function resolveTransitionTarget(raw: string, cfg: StateConfig): string {
	const resolved = resolveStateAlias(raw, cfg.stateAliases);
	assertNotClosedTarget(resolved, cfg.closedStates);
	return resolved;
}

/**
 * constraint 2：`comment` 是**流转留痕**——它只在有流转可留痕时有意义。
 *
 * 只给 `comment`（或给了 comment 却没给 `targetState`）⇒ 零 HTTP VALIDATION：静默吞掉
 * 等于让调用方以为"评论写了、状态也动了"。注意这里比票面的「孤立出现」更严：带了 title 但
 * 没带 targetState 的 comment 同样无处安放（update 没有独立的评论通道，评论只能随流转投递）。
 */
export function assertCommentRequiresTarget(comment?: string, targetState?: string): void {
	if (comment === undefined || targetState !== undefined) return;
	throw new OneDevError(
		"comment 在 update 里只能随**状态流转**投递：没有 targetState 就没有可留痕的流转（未发出任何请求）",
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: '要么带上 targetState（如 onedev_issue({action:"update", ref, targetState:"In Review", comment:"..."})）；要单独写评论请用 onedev_comment({action:"add"})',
		}
	);
}

/**
 * `claim({start:true})` 的目标态：config `states.inProgress` 的值（别名键大小写不敏感）。
 *
 * 缺失 ⇒ 零 HTTP VALIDATION 点名配置键。**不回落**到硬编码的 "In Progress"（ticket §6），
 * 也不回落成"用当前态"——那会让 `start:true` 变成静默无操作。
 */
export function resolveStartState(cfg: StateConfig): string {
	const index = aliasIndex(cfg.stateAliases);
	const hit = index.get(norm(START_ALIAS_KEY));
	if (hit === undefined || hit.length === 0)
		throw new OneDevError(
			`claim 的 start:true 需要 config "states.${START_ALIAS_KEY}"：本插件不把状态名硬编码进 src（未发出任何请求）`,
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: `在 ~/.config/pi-onedev/config.json 里配置 states，如 {"states": {"${START_ALIAS_KEY}": "In Progress"}}；不配则不要传 start:true`,
			}
		);
	assertNotClosedTarget(hit, cfg.closedStates);
	return hit;
}
