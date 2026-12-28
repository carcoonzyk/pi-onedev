/**
 * Shared types for pi-onedev.
 *
 * Wire shapes are the subset of OneDev 16.x REST payloads this extension
 * relies on (verified against a live instance; unknown fields are ignored
 * by design — we only read what we output).
 */

// ---------------------------------------------------------------------------
// Config / auth (SPEC "认证 v1")
// ---------------------------------------------------------------------------

export interface AccountCfg {
	/** e.g. `https://www.onedev.test` (no trailing slash) */
	server: string;
	/** PAT or password sent as the HTTP Basic password. Omit when `vaultKey` is set. */
	token?: string;
	/** pi-vault-rust key; the secret is fetched at client-build time. */
	vaultKey?: string;
}

export interface RawConfig {
	defaultAccount?: string;
	accounts?: Record<string, AccountCfg>;
	/** vNext: state names treated as terminal/closed by onedev_frontier + close. Default ["Closed"]. */
	closedStates?: string[];
	/** vNext: target state for reopen. Default "Open". */
	reopenState?: string;
	/**
	 * pi-onedev#156: 状态别名表（别名 → 实例真名），键大小写不敏感。
	 * 例：`{"inProgress": "In Progress", "inReview": "In Review"}`；
	 * `claim({start:true})` 读的键是 `inProgress`。
	 */
	states?: Record<string, string>;
}

/** A fully resolved account ready to build a client from. */
export interface ResolvedAccount {
	/** Account key: real name or `"env"` when synthesized from env vars. */
	name: string;
	server: string;
	/** Concrete credential; empty string while pending `vaultKey` resolution (makeClient fills it). */
	token: string;
	/** Set when the credential comes from pi-vault-rust (resolved before client construction). */
	vaultKey?: string;
	/** Basic-auth username. Defaults to `name`; env-synthesized accounts may override via PI_ONEDEV_USER (password auth needs the real username). */
	login?: string;
}

export interface ConfigSummary {
	configPath: string;
	defaultAccount: string | null;
	accounts: string[];
	warnings: string[];
}

// ---------------------------------------------------------------------------
// OneDev wire shapes (subset)
// ---------------------------------------------------------------------------

export interface User {
	id: number;
	name: string;
	fullName?: string | null;
	type?: string;
	disabled?: boolean;
}

export interface Project {
	id: number;
	name: string;
	path: string;
	description?: string | null;
	parentId?: number | null;
	createDate?: string;
	issueManagement?: boolean;
	codeManagement?: boolean;
}

interface IssueLastActivity {
	date?: string;
	description?: string;
	userId?: number;
}

export interface Issue {
	id: number;
	number: number;
	project?: number;
	projectId?: number;
	title: string;
	description?: string | null;
	state: string;
	submitDate?: string;
	lastActivity?: IssueLastActivity;
	confidential?: boolean;
	commentCount?: number;
	submitterId?: number;
}

export type IssueFields = Record<string, SerializableValue | null>;

type SerializableValue = string | number | boolean | SerializableValue[];

export interface IssueComment {
	id: number;
	userId?: number;
	content: string;
	date?: string;
	/** 被编辑过几次（服务端 `IssueComment.revisionCount`）。缺失 ⇒ 按 0 处理（pi-onedev#191）。 */
	revisionCount?: number;
}

export interface IssueLink {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
	position?: number;
}

export interface PullRequest {
	id: number;
	number: number;
	title: string;
	state?: string;
	targetProjectId?: number;
	sourceProjectId?: number;
	submitDate?: string;
	closedDate?: string | null;
	submitterId?: number;
}

/**
 * OneDev Iteration wire (subset of io.onedev.server.model.Iteration).
 * startDay/dueDay are EPOCH DAYS (days since epoch), not epoch millis.
 * `project` is the nested owning project (id + path).
 */
export interface Iteration {
	id: number;
	name: string;
	description?: string | null;
	/** Epoch day (Long) of the iteration start; may be null. */
	startDay?: number | null;
	/** Epoch day (Long) of the iteration due date; may be null. */
	dueDay?: number | null;
	closed: boolean;
	project?: Project | null;
}

export interface IterationBrief {
	id: number;
	name: string;
	description: string | null;
	closed: boolean;
	/** Epoch day (Long) of the iteration start; null when unset. */
	startDay: number | null;
	/** Epoch day (Long) of the iteration due date; null when unset. */
	dueDay: number | null;
	project: { id: number; path: string } | null;
}

export interface Build {
	id: number;
	number: number;
	status?: string;
	projectId?: number;
	projectPath?: string;
	jobName?: string;
	refName?: string;
	submitDate?: string;
	finishDate?: string;
}

// ---------------------------------------------------------------------------
// Output briefs (SPEC "输出精简": default brief, verbose = full wire shape)
// ---------------------------------------------------------------------------

/**
 * 列表/读面共用的工单简报。
 *
 * 🔴 `pi-onedev#206` resolution 13562 §1（唯一事实源 = `fields.Assignees`）：本类型**没有**
 * `assignees` 镜像字段（`pi-onedev#201` 回修 B3 删净）。它过去只在 `get` 路径上有值，
 * list / search 行**恒 null**、frontier 行**恒 []** —— 同一事实两处表示、其中一处永远不可信，
 * 模型读到 `null` 会以为无人认领去 `claim`，撞 `already-yours`。认领人只从字段面读。
 */
export interface IssueBrief {
	project: string | null;
	number: number;
	id: number;
	title: string;
	state: string;
	submitDate: string | null;
	urlHint: string;
}

/**
 * #5 unified single-operation brief: every single/mutating op (issues
 * create/get/update/close/reopen, comments add) carries this so callers can
 * chain update/close/comment with ZERO follow-up lookups. Batch `results[]`
 * success elements carry the same fields (batch/single isomorphic).
 */
export interface OpBrief {
	/** Canonical ref "projectPath#number" (identical string to urlHint). */
	ref: string;
	number: number;
	id: number;
	/** Issue state after the operation (omitted only when unknown). */
	state?: string;
	title?: string;
	urlHint: string;
	/** Absolute clickable URL derived from the account's server base; null when server/path unknown. */
	webUrl: string | null;
	/** Rendered one-line markdown summary, e.g. `[demo#3 ✅ Open->Closed] 标题`. */
	oneLiner: string;
}

export interface ProjectBrief {
	id: number;
	path: string;
	name: string;
	description: string | null;
	createDate: string | null;
	/** #1 foolproof: derived web/git URLs (server + flat projectPath). */
	webUrl: string | null;
	cloneUrl: string | null;
	httpUrl: string | null;
	sshUrl: string | null;
}
