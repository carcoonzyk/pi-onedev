/**
 * 迁移 apply 测试用的进程内假 OneDev（pi-onedev#195）。
 *
 * 与 `migrate-plan.test.ts` 里的只读假 client 不同，本夹具**真的会写**——它的价值不是
 * "证明没写"，而是让写路径可被逐字核对：每次写都记进 `writes`（方法 + 路径 + body），
 * 于是"附件先上传再发评论""墓碑先于硬删""评论按 (date,id) 升序"这些**顺序类判据**
 * 全部落在可断言的数据上，而不是靠读代码相信。
 *
 * 覆盖面（够用即止）：projects / issues / fields / comments / links / state-transitions /
 * 附件上传（`request`）与 daemon 下载（`downloadSitePath`）/ issue-comments 硬删。
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { OneDevError } from "../../src/client.js";

export interface FakeIssue {
	id: number;
	number: number;
	projectId: number;
	title: string;
	description: string;
	state: string;
	confidential: boolean;
	submitDate: string;
	submitterId: number;
	/** `GET /issues/{id}` 的 ownEstimatedTime（time tracking 不可见时服务端会删掉该键）。 */
	ownEstimatedTime?: number | null;
}

export interface FakeIteration {
	id: number;
	name: string;
	/** 迭代所属项目（服务端要求迭代项目是工单项目的自/祖先）。 */
	projectId: number;
}

export interface FakeComment {
	id: number;
	issueId: number;
	userId: number;
	date: string;
	content: string;
	revisionCount: number;
}

export interface FakeLink {
	id: number;
	sourceId: number;
	targetId: number;
	specId: number;
}

export interface WriteRecord {
	method: string;
	path: string;
	body: unknown;
}

export interface FakeWorldOptions {
	projects?: Array<{ id: number; path: string }>;
	issues?: FakeIssue[];
	comments?: FakeComment[];
	links?: FakeLink[];
	fields?: Record<string, unknown>;
	/** `/settings/issue` 的可读性：非 200 ⇒ 推断为"非管理员 token"。 */
	settingsStatus?: number;
	fieldsStatus?: number;
	precheckStatus?: number;
	/** 这些附件名上传必败（模拟跨项目 group 拒收）。 */
	failUploadNames?: string[];
	/** 第 N 次评论 POST 抛错（N 从 1 计；用于"半迁移信封点名步骤"）。 */
	failCommentPostAt?: number;
	/** 附件字节（附件路径 → 文本内容）。 */
	bytes?: Record<string, string>;
	/** 迭代目录（`GET /issues/{id}/iterations` 的数据源）。 */
	iterations?: FakeIteration[];
	/** 工单 → 已排期迭代 id（源排期）。 */
	issueIterations?: Record<number, number[]>;
}

const SRC_PROJECT = { id: 11, path: "src/proj" };
export const DST_PROJECT = { id: 22, path: "dst/proj" };

export function defaultWorld(): FakeWorldOptions {
	return {
		projects: [SRC_PROJECT, DST_PROJECT],
		issues: [
			{
				id: 101,
				number: 196,
				projectId: 11,
				title: "迁移源工单",
				description: "阻塞 #7 与 #196",
				state: "Open",
				confidential: false,
				submitDate: "2026-11-26T06:33:12.079+00:00",
				submitterId: 5,
			},
			// 链接对端：未迁移工单（跨项目原生链接保持 specId/方向）。
			{
				id: 201,
				number: 42,
				projectId: 11,
				title: "关联对端（未迁移）",
				description: "peer",
				state: "Open",
				confidential: false,
				submitDate: "2026-11-01T00:00:00.000Z",
				submitterId: 5,
			},
		],
		// 故意乱序：服务端数组顺序 ≠ 时间顺序（#191）。
		comments: [
			{
				id: 9001,
				issueId: 101,
				userId: 7,
				date: "2026-11-02T00:00:00Z",
				content: "后发生的评论 #196",
				revisionCount: 1,
			},
			{
				id: 9002,
				issueId: 101,
				userId: 8,
				date: "2026-11-01T00:00:00Z",
				content: "先发生的评论",
				revisionCount: 0,
			},
		],
		links: [{ id: 55, sourceId: 101, targetId: 201, specId: 3 }],
		fields: { Priority: "Major", Type: ["Task"], Iteration: "Sprint 1" },
		settingsStatus: 200,
		fieldsStatus: 200,
		precheckStatus: 200,
		bytes: {
			"/~downloads/projects/11/attachments/uuid-196/shot.png": "PNG-BYTES-196",
			"/~downloads/projects/11/attachments/uuid-196/log.txt": "LOG-BYTES-196",
		},
	};
}

export class FakeMigrateClient {
	readonly server = "https://mock.onedev.test";
	readonly accountName = "operator";
	readonly requests: string[] = [];
	readonly writes: WriteRecord[] = [];
	/** token 持有人（`me()` 的回源）。 */
	readonly operator = { id: 1, name: "operator" };
	projects: Array<{ id: number; path: string }>;
	issues: FakeIssue[];
	comments: FakeComment[];
	links: FakeLink[];
	readonly fields: Record<string, unknown>;
	readonly iterations: FakeIteration[];
	readonly issueIterations: Map<number, number[]>;
	private readonly w: FakeWorldOptions;
	private nextIssueId = 900;
	private nextNumber = 601;
	private nextCommentId = 9500;
	private nextLinkId = 700;
	private uploadSerial = 0;
	private downloads: string | null = null;

	constructor(opts: FakeWorldOptions = defaultWorld()) {
		this.w = opts;
		this.projects = [...(opts.projects ?? [])];
		this.issues = (opts.issues ?? []).map((i) => ({ ...i }));
		this.comments = (opts.comments ?? []).map((c) => ({ ...c }));
		this.links = (opts.links ?? []).map((l) => ({ ...l }));
		this.fields = { ...(opts.fields ?? {}) };
		this.iterations = (opts.iterations ?? []).map((i) => ({ ...i }));
		this.issueIterations = new Map(
			Object.entries(opts.issueIterations ?? {}).map(([id, ids]) => [Number(id), [...ids]])
		);
	}

	async me(): Promise<{ id: number; name: string }> {
		return { ...this.operator };
	}

	mask(text: string): string {
		return text;
	}

	metricsSnapshot(): Record<string, unknown> {
		return {};
	}

	issue(id: number): FakeIssue {
		const hit = this.issues.find((i) => i.id === id);
		if (hit === undefined) throw new OneDevError(`HTTP 404: issue ${String(id)}`, 404);
		return hit;
	}

	commentsOf(issueId: number): FakeComment[] {
		return this.comments.filter((c) => c.issueId === issueId);
	}

	iterationsOf(issueId: number): number[] {
		return [...(this.issueIterations.get(issueId) ?? [])];
	}

	estimatedTimeOf(issueId: number): number | null {
		return this.issue(issueId).ownEstimatedTime ?? null;
	}

	attachmentsUploaded(): string[] {
		return this.writes
			.filter((w) => w.method === "POST" && w.path.includes("/attachments/"))
			.map((w) => w.path);
	}

	private issueByNumber(number: number, projectPath?: string): FakeIssue[] {
		const projectId = projectPath
			? this.projects.find((p) => p.path === projectPath)?.id
			: undefined;
		return this.issues.filter(
			(i) => i.number === number && (projectId === undefined || i.projectId === projectId)
		);
	}

	async get<T>(p: string, query?: Record<string, unknown>): Promise<T> {
		this.requests.push(`GET ${p}`);
		if (p === "/projects") return this.projects as unknown as T;
		if (p.startsWith("/projects/")) {
			const id = Number(p.slice("/projects/".length));
			const project = this.projects.find((x) => x.id === id);
			if (project === undefined) throw new OneDevError(`HTTP 404: project ${String(id)}`, 404);
			return project as unknown as T;
		}
		if (p === "/tod/get-valid-issue-fields") {
			if (this.w.fieldsStatus !== 200)
				throw new OneDevError("HTTP 403: forbidden", this.w.fieldsStatus);
			return {
				Priority: { description: "Expects one of: Major, Minor", type: "scalar" },
				Type: { description: "Expects one or more of: Task, Bug", type: "array" },
			} as T;
		}
		if (p === "/tod/get-valid-issue-links")
			return ["Blocks", "Blocked By", "Related", "Sub Issues"] as unknown as T;
		if (p === "/settings/issue") {
			if (this.w.settingsStatus !== 200)
				throw new OneDevError("HTTP 403: forbidden", this.w.settingsStatus);
			return {
				stateSpecs: [{ name: "Open" }, { name: "Closed" }],
				fieldSpecs: [
					{
						name: "Priority",
						choiceProvider: { choices: [{ value: "Major" }, { value: "Minor" }] },
					},
					{ name: "Type", choiceProvider: { choices: [{ value: "Task" }, { value: "Bug" }] } },
				],
			} as T;
		}
		if (p === "/issues") {
			const q = String(query?.query ?? "");
			if (q.includes('"Description" contains')) {
				if (this.w.precheckStatus !== 200)
					throw new OneDevError("HTTP 403: forbidden", this.w.precheckStatus);
				return this.issues.filter((i) => i.description.includes("pi-onedev:migrated-from:")) as T;
			}
			const number = /"Number" is "(\d+)"/.exec(q)?.[1];
			const project = /"Project" is "([^"]+)"/.exec(q)?.[1];
			return this.issueByNumber(Number(number), project) as unknown as T;
		}
		if (/^\/issues\/\d+$/.test(p)) return this.issue(Number(p.split("/")[2])) as unknown as T;
		if (/^\/issues\/\d+\/fields$/.test(p)) return this.fields as T;
		if (/^\/issues\/\d+\/comments$/.test(p)) {
			const id = Number(p.split("/")[2]);
			return this.commentsOf(id) as unknown as T;
		}
		if (/^\/issues\/\d+\/links$/.test(p)) {
			const id = Number(p.split("/")[2]);
			return this.links.filter((l) => l.sourceId === id || l.targetId === id) as unknown as T;
		}
		if (/^\/issues\/\d+\/attachments$/.test(p)) return [] as unknown as T;
		if (/^\/issues\/\d+\/iterations$/.test(p)) {
			const id = Number(p.split("/")[2]);
			const ids = this.issueIterations.get(id) ?? [];
			return ids.map((iid) => {
				const it = this.iterations.find((x) => x.id === iid);
				if (it === undefined) throw new OneDevError(`HTTP 404: iteration ${String(iid)}`, 404);
				const proj = this.projects.find((x) => x.id === it.projectId);
				return {
					id: it.id,
					name: it.name,
					project: proj === undefined ? null : { id: proj.id, path: proj.path },
				};
			}) as unknown as T;
		}
		throw new Error(`fake: unhandled GET ${p}`);
	}

	async getPaged<T>(p: string, query?: Record<string, unknown>, _limit?: number): Promise<T[]> {
		return (await this.get<T[]>(p, query)) as T[];
	}

	async getPagedResult<T>(p: string, query?: Record<string, unknown>) {
		const items = (await this.get<T[]>(p, query)) as T[];
		return {
			items,
			exhausted: true,
			completeness: { returned: items.length, truncated: false, nextOffset: null },
		};
	}

	async post(p: string, body?: unknown): Promise<unknown> {
		this.writes.push({ method: "POST", path: p, body });
		if (p === "/issues") {
			const b = body as { projectId: number; title: string; description?: string };
			const issue: FakeIssue = {
				id: this.nextIssueId++,
				number: this.nextNumber++,
				projectId: b.projectId,
				title: b.title,
				description: b.description ?? "",
				state: "Open",
				confidential: false,
				submitDate: "2026-11-26T12:00:00.000Z",
				submitterId: this.operator.id,
			};
			this.issues.push(issue);
			return issue.id;
		}
		if (/^\/issues\/\d+\/description$/.test(p)) {
			this.issue(Number(p.split("/")[2])).description = String(body ?? "");
			return null;
		}
		if (/^\/issues\/\d+\/confidential$/.test(p)) {
			this.issue(Number(p.split("/")[2])).confidential = body === true;
			return null;
		}
		if (p === "/issue-comments") {
			const b = body as { issueId: number; userId: number; content: string };
			const posted = this.writes.filter((w) => w.path === "/issue-comments").length;
			if (this.w.failCommentPostAt !== undefined && posted === this.w.failCommentPostAt)
				throw new OneDevError("HTTP 500: comment post exploded", 500);
			const comment: FakeComment = {
				id: this.nextCommentId++,
				issueId: b.issueId,
				userId: b.userId,
				date: "2026-11-26T12:00:00.000Z",
				content: b.content,
				revisionCount: 0,
			};
			this.comments.push(comment);
			return comment.id;
		}
		if (p === "/issue-links") {
			const b = body as { sourceId: number; targetId: number; specId: number };
			this.links.push({ id: this.nextLinkId++, ...b });
			return this.nextLinkId - 1;
		}
		const setIterations = /^\/issues\/(\d+)\/iterations$/.exec(p);
		if (setIterations !== null) {
			const id = Number(setIterations[1]);
			const issue = this.issue(id);
			const targetPath = this.projects.find((x) => x.id === issue.projectId)?.path ?? "";
			const ids = (body as number[] | undefined) ?? [];
			for (const iid of ids) {
				const it = this.iterations.find((x) => x.id === iid);
				if (it === undefined) throw new OneDevError(`HTTP 404: iteration ${String(iid)}`, 404);
				const ip = this.projects.find((x) => x.id === it.projectId)?.path ?? "";
				// 服务端判据：迭代项目必须是工单项目的自/祖先，否则 406。
				if (!(targetPath === ip || targetPath.startsWith(`${ip}/`)))
					throw new OneDevError(
						"HTTP 406: Iteration is not defined in project hierarchy of the issue",
						406
					);
			}
			this.issueIterations.set(id, [...ids]);
			return null;
		}
		const setEstimate = /^\/issues\/(\d+)\/own-estimated-time$/.exec(p);
		if (setEstimate !== null) {
			this.issue(Number(setEstimate[1])).ownEstimatedTime = Number(body);
			return null;
		}
		const transition = /^\/issues\/(\d+)\/state-transitions$/.exec(p);
		if (transition !== null) {
			const b = body as { state: string };
			const issue = this.issue(Number(transition[1]));
			issue.state = b.state;
			return null;
		}
		throw new Error(`fake: unhandled POST ${p}`);
	}

	async put(p: string): Promise<never> {
		this.writes.push({ method: "PUT", path: p, body: undefined });
		throw new Error(`fake: 不预期 PUT ${p}`);
	}

	async del(p: string): Promise<unknown> {
		this.writes.push({ method: "DELETE", path: p, body: undefined });
		const m = /^\/issue-comments\/(\d+)$/.exec(p);
		if (m === null) throw new Error(`fake: unhandled DELETE ${p}`);
		const id = Number(m[1]);
		const before = this.comments.length;
		this.comments = this.comments.filter((c) => c.id !== id);
		if (this.comments.length === before) throw new OneDevError(`HTTP 404: comment ${id}`, 404);
		return null;
	}

	async request(method: string, p: string, opts?: { body?: unknown }): Promise<unknown> {
		this.writes.push({
			method,
			path: p,
			body: opts?.body instanceof Uint8Array ? "<bytes>" : opts?.body,
		});
		const upload = /^\/issues\/(\d+)\/attachments\/([^/]+)$/.exec(p);
		if (method === "POST" && upload !== null) {
			const name = decodeURIComponent(upload[2] as string);
			if (this.w.failUploadNames?.includes(name) === true)
				throw new OneDevError(`HTTP 400: attachment ${name} rejected`, 400);
			const issueId = Number(upload[1]);
			const issue = this.issue(issueId);
			this.uploadSerial += 1;
			const url = `/~downloads/projects/${String(issue.projectId)}/attachments/uuid-new-${String(this.uploadSerial)}/${upload[2] as string}`;
			return url;
		}
		throw new Error(`fake: unhandled REQUEST ${method} ${p}`);
	}

	/** daemon 侧下载的替身：在 /mnt/tmp 下造一个真实临时文件并返回描述。 */
	async downloadSitePath(sitePath: string) {
		const body = this.w.bytes?.[sitePath];
		if (body === undefined) throw new OneDevError(`HTTP 404: ${sitePath}`, 404);
		this.requests.push(`DOWNLOAD ${sitePath}`);
		if (this.downloads === null)
			this.downloads = mkdtempSync(path.join("/mnt/tmp", "migrate-fake-"));
		// 生产契约（download.ts）：文件必须落在 root 的**子目录**里，root 由 daemon 声明。
		const dir = path.join(this.downloads, `uuid-${String(this.uploadSerial + 1)}`);
		mkdirSync(dir, { recursive: true });
		const file = path.join(dir, path.basename(sitePath));
		writeFileSync(file, body);
		return {
			path: file,
			root: this.downloads,
			bytes: Buffer.byteLength(body),
			contentType: "application/octet-stream",
			sha256: createHash("sha256").update(body).digest("hex"),
			fileName: path.basename(sitePath),
		};
	}
}

export function asMigrateClient(
	fake: FakeMigrateClient
): import("../../src/client.js").OneDevClient {
	return fake as unknown as import("../../src/client.js").OneDevClient;
}
