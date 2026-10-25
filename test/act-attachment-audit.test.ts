/**
 * 判据：工单**证据链面**（pi-onedev#64）—— 二进制附件上传 + 变更审计时间线。
 *
 * ---------------------------------------------------------------------------
 * 每个轴为什么这样断言
 * ---------------------------------------------------------------------------
 * 1. **上传**：判据不在"函数返回了个 url"，而在**服务端收到的字节与头**：
 *    `content-type` 必须是 `application/octet-stream`（`@Consumes` 声明如此，发
 *    `application/json` 会 415），请求体必须**逐字节等于**本地文件。夹具还故意用
 *    `报告 (1).png` 这个名字——`encodeURIComponent` 不编码 `!'()*`，而客户端出站
 *    路径白名单只允许 `[A-Za-z0-9\-._~/%]`，不补编码会被自家拦截拒发（历史上这是
 *    一类真实静默失败）。负控：`../evil.txt` 必须在**零请求**的情况下 VALIDATION。
 * 2. **服务端改名**：`DefaultAttachmentService` 同名会加 `_2`，URL 里的名字才是真名。
 *    所以 `attachmentName` 必须取自响应 URL，而不是本地文件名。
 * 3. **审计流**：`data` 是多态载荷，`IssueDescriptionChangeData` 携带**整篇正文**。
 *    判据：`summary` 有界（<= MAX_SUMMARY_CHARS）且**不含正文标记串**，`detail`
 *    只报字符数——防止把 10KB 正文灌进上下文。未知 `@type` 必须 `unknown:true`
 *    并列出字段名（服务器新增类型时看得见，而不是静默成一行空话）。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type FakeActServer, startFakeActServer } from "./support/fake-act-server.js";

const { default: register } = await import(new URL("../dist/index.js", import.meta.url).href);
const audit = await import(new URL("../dist/audit.js", import.meta.url).href);
const attachments = await import(new URL("../dist/attachments.js", import.meta.url).href);

const PROJECT = "demo/proj";
const ISSUE_ID = 1404;
const ISSUE_NUMBER = 64;
const REF = `${PROJECT}#${ISSUE_NUMBER}`;

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadActTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_act");
	if (!def) throw new Error("onedev_act not registered");
	return def;
}

/** 在假服务上跑一段工具调用；env 原样恢复（不留宿主污染）。 */
async function withActServer<T>(
	opts: Parameters<typeof startFakeActServer>[0],
	fn: (srv: FakeActServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeActServer(opts);
	const saved = { server: process.env.PI_ONEDEV_SERVER, token: process.env.PI_ONEDEV_TOKEN };
	process.env.PI_ONEDEV_SERVER = srv.base;
	process.env.PI_ONEDEV_TOKEN = "fixture-token-0123456789";
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
		if (saved.server === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_SERVER");
		else process.env.PI_ONEDEV_SERVER = saved.server;
		if (saved.token === undefined) Reflect.deleteProperty(process.env, "PI_ONEDEV_TOKEN");
		else process.env.PI_ONEDEV_TOKEN = saved.token;
	}
}

async function callAct(params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await loadActTool().execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const issue = {
	id: ISSUE_ID,
	number: ISSUE_NUMBER,
	title: "证据链工单",
	state: "Open",
	projectPath: PROJECT,
};

/** 审计夹具：故意**乱序**给出，验证客户端按时间升序归一。 */
const LONG_BODY_MARKER = "SENTINEL_BODY_SHOULD_NEVER_APPEAR_IN_SUMMARY";
const longBody = `${LONG_BODY_MARKER}\n${"x".repeat(3000)}`;

const CHANGES = [
	{
		id: 30,
		date: "2026-10-26T03:00:00.000+00:00",
		userId: 7,
		issueId: ISSUE_ID,
		data: {
			"@type": "IssueTitleChangeData",
			oldTitle: "旧标题",
			newTitle: "新标题",
		},
	},
	{
		id: 10,
		date: "2026-10-24T01:00:00.000+00:00",
		userId: 1,
		issueId: ISSUE_ID,
		data: {
			"@type": "IssueStateChangeData",
			oldState: "Open",
			newState: "Closed",
			oldFields: {},
			newFields: {},
		},
	},
	{
		id: 20,
		date: "2026-10-25T02:00:00.000+00:00",
		userId: 1,
		issueId: ISSUE_ID,
		data: {
			"@type": "IssueDescriptionChangeData",
			oldDescription: "short",
			newDescription: longBody,
		},
	},
	{
		id: 40,
		date: "2026-10-26T04:00:00.000+00:00",
		userId: 1,
		issueId: ISSUE_ID,
		data: {
			"@type": "IssueFieldChangeData",
			oldFields: { Assignees: { name: "Assignees", type: "User", values: [] } },
			newFields: {
				Assignees: { name: "Assignees", type: "User", values: ["carcoonzyk"] },
			},
		},
	},
	{
		id: 50,
		date: "2026-10-26T05:00:00.000+00:00",
		userId: 1,
		issueId: ISSUE_ID,
		data: { "@type": "IssueFutureKindChangeData", alpha: 1, beta: "two" },
	},
];

describe("#64 附件上传（字节级判据）", () => {
	it("发送原始字节 + octet-stream，URL/绝对 URL/markdown 均来自服务端响应", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-onedev-att-"));
		const filePath = join(dir, "报告 (1).png");
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
		await writeFile(filePath, bytes);
		try {
			await withActServer({ issues: [issue] }, async (srv) => {
				const r = await callAct({ action: "attachment", ref: REF, attachmentPath: filePath });
				expect(srv.uploads).toHaveLength(1);
				const up = srv.uploads[0];
				// ① 头：不是 octet-stream 就会被服务端 415（历史真实失败形态）
				expect(up.contentType).toBe("application/octet-stream");
				// ② 体：逐字节相等（不是 base64、不是 JSON 包一层）
				expect(up.bytes.equals(bytes)).toBe(true);
				expect(up.bytes.length).toBe(bytes.length);
				// ③ 名字：路径段编码必须能原样解回中文 + 空格 + 括号
				expect(up.name).toBe("报告 (1).png");
				// ④ 返回面
				expect(r.url).toBe(`/~downloads/projects/11/attachments/uuid-${ISSUE_ID}/报告 (1).png`);
				expect(r.absoluteUrl).toBe(`${srv.base}${r.url}`);
				expect(r.bytes).toBe(bytes.length);
				expect(String(r.markdown).startsWith("![")).toBe(true);
				expect(r.number).toBe(ISSUE_NUMBER);
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("attachmentName 取服务端 URL 里的真名（同名去重 `_2` 时不得回本地名）", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-onedev-att-"));
		const filePath = join(dir, "report.html");
		await writeFile(filePath, "<html>gate log</html>");
		try {
			await withActServer({ issues: [issue] }, async (srv) => {
				srv.setUploadedName("report_2.html");
				const r = await callAct({ action: "attachment", ref: REF, attachmentPath: filePath });
				expect(r.attachmentName).toBe("report_2.html");
				expect(String(r.url).endsWith("/report_2.html")).toBe(true);
				// 非图片扩展名给下载式链接，不给 `![]()`
				expect(String(r.markdown).startsWith("[")).toBe(true);
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("危险文件名在**零请求**下拒绝（VALIDATION），不是发出去再等 4xx", async () => {
		await withActServer({ issues: [issue] }, async (srv) => {
			for (const bad of ["../evil.txt", "a/b.txt", "..", "  "]) {
				const r = await callAct({
					action: "attachment",
					ref: REF,
					attachmentPath: "/tmp/whatever.txt",
					attachmentName: bad,
				});
				expect(r.status, `bad=${JSON.stringify(bad)}`).toBe("error");
				expect(r.code, `bad=${JSON.stringify(bad)}`).toBe("VALIDATION");
			}
			expect(srv.requests).toHaveLength(0);
		});
	});

	it("encodePathSegment：补编码 `!'()*` 后仍能过客户端出站白名单", () => {
		const seg = attachments.encodePathSegment("a!b'c(d)e*f 报告.png");
		expect(seg).not.toMatch(/[!'()*]/);
		expect(/^\/[A-Za-z0-9\-._~/%]*$/.test(`/${seg}`)).toBe(true);
		expect(decodeURIComponent(seg)).toBe("a!b'c(d)e*f 报告.png");
	});
});

describe("#64 变更审计时间线", () => {
	it("按时间升序归一，kind/summary/detail 结构化（不是原样回吐 data）", async () => {
		await withActServer({ issues: [issue], changes: { [ISSUE_ID]: CHANGES } }, async () => {
			const r = await callAct({ action: "audit", ref: REF });
			const changes = r.changes as Record<string, unknown>[];
			expect(r.totalCount).toBe(5);
			expect(changes.map((c) => c.id)).toEqual([10, 20, 30, 40, 50]);
			expect(changes.map((c) => c.kind)).toEqual([
				"state_change",
				"description_change",
				"title_change",
				"field_change",
				"future_kind_change",
			]);

			// 状态变更：两个状态名都在摘要里
			expect(String(changes[0].summary)).toContain("Open");
			expect(String(changes[0].summary)).toContain("Closed");

			// 正文变更：有界 + 只报字符数（正文标记串绝不出现在摘要里）
			const desc = changes[1];
			expect(String(desc.summary).length).toBeLessThanOrEqual(audit.MAX_SUMMARY_CHARS);
			expect(String(desc.summary)).not.toContain(LONG_BODY_MARKER);
			expect((desc.detail as Record<string, unknown>).newChars).toBe(longBody.length);
			expect((desc.detail as Record<string, unknown>).oldChars).toBe("short".length);

			// 字段变更：改名后的字段名进摘要
			expect(String(changes[3].summary)).toContain("Assignees");
			expect(String(changes[3].summary)).toContain("carcoonzyk");

			// 未知类型：不静默成空话，标 unknown 且列出字段名
			expect(changes[4].unknown).toBe(true);
			expect(String(changes[4].summary)).toContain("alpha");
			expect(changes[0].unknown).toBe(false);
		});
	});

	it("窗口化单一真相：truncated ⇔ returned < totalCount，nextOffset 可续读", async () => {
		await withActServer({ issues: [issue], changes: { [ISSUE_ID]: CHANGES } }, async () => {
			const first = await callAct({ action: "audit", ref: REF, limit: 2 });
			expect(first.returned).toBe(2);
			expect(first.totalCount).toBe(5);
			expect(first.truncated).toBe(true);
			expect(first.nextOffset).toBe(2);
			const second = await callAct({ action: "audit", ref: REF, limit: 2, offset: 2 });
			expect((second.changes as { id: number }[]).map((c) => c.id)).toEqual([30, 40]);
			const tail = await callAct({ action: "audit", ref: REF, limit: 2, offset: 4 });
			expect(tail.returned).toBe(1);
			// truncated 的判据是「窗口未覆盖全部条目」（与评论窗口 #83 同一真相），
			// **不是**「后面还有更多」——所以尾部窗口也 true，而 nextOffset 为 null。
			expect(tail.truncated).toBe(true);
			expect(tail.nextOffset).toBeNull();
		});
	});

	it("order:desc 直接读尾部裁决（与服务端数组顺序无关）", async () => {
		await withActServer({ issues: [issue], changes: { [ISSUE_ID]: CHANGES } }, async () => {
			const r = await callAct({ action: "audit", ref: REF, auditOrder: "desc", limit: 2 });
			expect((r.changes as { id: number }[]).map((c) => c.id)).toEqual([50, 40]);
			expect(r.order).toBe("desc");
		});
	});
});
