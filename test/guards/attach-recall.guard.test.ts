/**
 * 判据：附件**回取**的工具面（pi-onedev#192 移植到 #214 八叶面）—— 真 daemon + 真 UDS + 假 OneDev。
 *
 * 搬迁：`onedev_act action:"attachment"` 随 #214 拆面消失，能力落到 `onedev_attach` 单动作叶；
 * 子形状由取值表达（同 `onedev_build`），旧的 `attachmentAction` 开关不再存在：
 *   - `{ref}` ⇒ list；`{ref, attachmentPath}` ⇒ upload；`{attachmentUrl, outputPath}` ⇒ download。
 *
 * 为什么走全链而不是打桩：这条能力的难点全在**跨进程边界**（凭证只在 daemon、字节落盘在 daemon、
 * 业务层只搬文件）。用 Direct 或 mock 传输出来的绿，恰好绕过了唯一的难点。
 *
 * 断言打的都是可复核事实：假上游收到的路径/Authorization、磁盘上的字节、sha256、以及
 * daemon 临时根里**有没有残留**（失败即清理）。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { installBusinessEnv } from "../support/business-runtime-fixture.js";
import { type FakeActServer, startFakeActServer } from "../support/fake-act-server.js";

const { default: register } = await import(new URL("../../dist/index.js", import.meta.url).href);

const PROJECT = "demo/proj";
const ISSUE_ID = 1404;
const ISSUE_NUMBER = 64;
const REF = `${PROJECT}#${ISSUE_NUMBER}`;
const GROUP = `uuid-${ISSUE_ID}`;
const NAME = "报告 (1).png";
const OK_URL = `/~downloads/projects/11/attachments/${GROUP}/${encodeURIComponent(NAME)}`;
const COMMENT_URL = `/~downloads/projects/11/attachments/${GROUP}/log.txt`;

/** daemon 的下载临时根：必须落在 /mnt/tmp（施工纪律：禁止 /tmp），并在本文件首建客户端前生效。 */
const DOWNLOAD_ROOT = mkdtempSync(path.join("/mnt/tmp", "pi-onedev-tool-dl-"));
const PREVIOUS_DOWNLOAD_ROOT = process.env.PI_ONEDEV_DOWNLOAD_ROOT;
process.env.PI_ONEDEV_DOWNLOAD_ROOT = DOWNLOAD_ROOT;
afterAll(() => {
	if (PREVIOUS_DOWNLOAD_ROOT === undefined)
		Reflect.deleteProperty(process.env, "PI_ONEDEV_DOWNLOAD_ROOT");
	else process.env.PI_ONEDEV_DOWNLOAD_ROOT = PREVIOUS_DOWNLOAD_ROOT;
	rmSync(DOWNLOAD_ROOT, { recursive: true, force: true });
});

interface ToolDef {
	name: string;
	execute: (
		_id: string,
		params: Record<string, unknown>
	) => Promise<{ content: [{ text: string }] }>;
}

function loadAttachTool(): ToolDef {
	const defs: ToolDef[] = [];
	(register as (api: unknown) => void)({
		on() {},
		registerTool(def: ToolDef) {
			defs.push(def);
		},
		registerCommand() {},
		async notify() {},
	});
	const def = defs.find((d) => d.name === "onedev_attach");
	if (!def) throw new Error("onedev_attach not registered");
	return def;
}

async function callAttach(params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await loadAttachTool().execute("t", params);
	return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const PAYLOAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);

const issue = {
	id: ISSUE_ID,
	number: ISSUE_NUMBER,
	title: "附件回取工单",
	state: "Open",
	projectPath: PROJECT,
	uuid: GROUP,
	description: [
		`截图见 ${OK_URL}`,
		`重复引用 ${OK_URL}`,
		"坏引用 /~downloads/projects/11/attachments/../evil.png",
	].join("\n\n"),
};

const COMMENTS = {
	[ISSUE_ID]: [
		{
			id: 7001,
			userId: 1,
			date: "2026-11-01T00:00:00.000+00:00",
			content: `构建日志 ${COMMENT_URL}`,
		},
	],
};

async function withServer<T>(
	opts: Parameters<typeof startFakeActServer>[0],
	fn: (srv: FakeActServer) => Promise<T>
): Promise<T> {
	const srv = await startFakeActServer(opts);
	installBusinessEnv({ server: srv.base });
	try {
		return await fn(srv);
	} finally {
		await srv.stop();
	}
}

function tempOut(name = "out.png"): { dir: string; out: string } {
	const dir = mkdtempSync(path.join("/mnt/tmp", "pi-onedev-out-"));
	return { dir, out: path.join(dir, name) };
}

describe("#192 list 子形状：只扫 markdown 引用，覆盖范围显式", () => {
	it("提取/去重/referencedBy/invalidRefs/coverage 全部来自真实正文与评论", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			const r = await callAttach({ ref: REF });
			expect(r.coverage).toBe("markdown-referenced");
			expect(r.maybeUnlisted).toBe(true);
			expect(r.projectId).toBe(11);
			expect(r.attachmentGroup).toBe(GROUP);
			expect(r.total).toBe(2);
			const rows = r.attachments as { name: string; url: string; referencedBy: string[] }[];
			expect(rows.map((a) => a.name)).toEqual([NAME, "log.txt"]);
			expect(rows[0]?.referencedBy).toEqual(["description"]);
			expect(rows[1]?.url).toBe(COMMENT_URL);
			expect(rows[1]?.referencedBy).toEqual(["comment:7001"]);
			const invalid = r.invalidRefs as { ref: string; reason: string; source: string }[];
			expect(invalid).toHaveLength(1);
			expect(invalid[0]?.ref).toContain("/~downloads/projects/11/attachments/../evil.png");
			expect(invalid[0]?.reason.length).toBeGreaterThan(0);
			expect(invalid[0]?.source).toBe("description");
			expect(r.scanned).toEqual({ description: true, comments: 1 });
			// 只读：一个下载请求都不该发
			expect(srv.downloads).toHaveLength(0);
		});
	});
});

describe("#192 download 子形状：字节往返 + sha256 + 默认不覆盖 + 临时清理", () => {
	it("落盘字节与上游一致，sha256 可复核，临时根无残留", async () => {
		const { dir, out } = tempOut();
		try {
			await withServer(
				{ issues: [issue], comments: COMMENTS, files: { [NAME]: PAYLOAD } },
				async (srv) => {
					const r = await callAttach({
						attachmentUrl: OK_URL,
						outputPath: out,
					});
					expect(r.path).toBe(out);
					expect(r.bytes).toBe(PAYLOAD.length);
					expect(r.sha256).toBe(createHash("sha256").update(PAYLOAD).digest("hex"));
					expect(readFileSync(out).equals(PAYLOAD)).toBe(true);
					expect(String(r.contentType)).toContain("octet-stream");
					// 真的打到了站点路径，且凭证来自 daemon（Basic）
					expect(srv.downloads.map((d) => d.path)).toEqual([OK_URL]);
					expect(String(srv.downloads[0]?.authorization).startsWith("Basic ")).toBe(true);
					// 临时根里没有残留（成功后清理）
					expect(readdirSync(DOWNLOAD_ROOT)).toEqual([]);
				}
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("默认不覆盖：已存在即 VALIDATION 且零下载；overwrite:true 才覆盖", async () => {
		const { dir, out } = tempOut();
		writeFileSync(out, "pre-existing");
		try {
			await withServer(
				{ issues: [issue], comments: COMMENTS, files: { [NAME]: PAYLOAD } },
				async (srv) => {
					const refused = await callAttach({
						attachmentUrl: OK_URL,
						outputPath: out,
					});
					expect(refused.code).toBe("VALIDATION");
					expect(srv.downloads).toHaveLength(0);
					expect(readFileSync(out, "utf8")).toBe("pre-existing");
					const ok = await callAttach({
						attachmentUrl: OK_URL,
						outputPath: out,
						overwrite: true,
					});
					expect(ok.overwritten).toBe(true);
					expect(readFileSync(out).equals(PAYLOAD)).toBe(true);
					expect(srv.downloads).toHaveLength(1);
				}
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("64 MiB 预检：上游声明超大时明确报错且不留临时文件", async () => {
		const { dir, out } = tempOut();
		try {
			await withServer(
				{ issues: [issue], comments: COMMENTS, files: { [NAME]: PAYLOAD }, oversize: [NAME] },
				async () => {
					const r = await callAttach({
						attachmentUrl: OK_URL,
						outputPath: out,
					});
					expect(r.status).toBe("error");
					expect(String(r.message)).toMatch(/64|byte|limit/);
					expect(readdirSync(DOWNLOAD_ROOT)).toEqual([]);
				}
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("#192/#214 工具面分派：取值表达子形状（无 action 开关）、缺参 VALIDATION、跨形状参数拒绝", () => {
	it("无 ref 也无 download 键 ⇒ VALIDATION 点名参数（零请求）", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			const r = await callAttach({});
			expect(r.code).toBe("VALIDATION");
			expect(String(r.message) + String(r.hint)).toContain("ref");
			expect(srv.requests).toHaveLength(0);
		});
	});

	it("只给 attachmentName 不给 attachmentPath ⇒ upload 缺参 VALIDATION（零请求）", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			const r = await callAttach({ ref: REF, attachmentName: "x.bin" });
			expect(r.code).toBe("VALIDATION");
			expect(String(r.message) + String(r.hint)).toContain("attachmentPath");
			expect(srv.requests).toHaveLength(0);
		});
	});

	it("有 attachmentPath ⇒ upload（向后兼容 4 工具面）", async () => {
		const { dir, out } = tempOut("upload.bin");
		writeFileSync(out, PAYLOAD);
		try {
			await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
				const r = await callAttach({ ref: REF, attachmentPath: out });
				expect(srv.uploads).toHaveLength(1);
				expect(String(r.url).startsWith("/~downloads/")).toBe(true);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("download 缺 url / outputPath ⇒ VALIDATION（零请求）", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			for (const params of [
				{ outputPath: "/mnt/tmp/x.bin" },
				{ attachmentUrl: OK_URL },
				{ ref: REF, overwrite: true },
			]) {
				const r = await callAttach(params as Record<string, unknown>);
				expect(r.code, JSON.stringify(params)).toBe("VALIDATION");
			}
			expect(srv.requests).toHaveLength(0);
		});
	});

	it("跨形状参数拒绝：upload 带 download 键 / download 带 attachmentPath 都报 VALIDATION", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			const a = await callAttach({
				ref: REF,
				attachmentPath: "/mnt/tmp/whatever.bin",
				attachmentUrl: OK_URL,
				outputPath: "/mnt/tmp/x.bin",
			});
			expect(a.code).toBe("VALIDATION");
			expect(String(a.message)).toContain("混用");
			const b = await callAttach({
				attachmentPath: "/mnt/tmp/whatever.bin",
				attachmentUrl: OK_URL,
				outputPath: "/mnt/tmp/x.bin",
			});
			expect(b.code).toBe("VALIDATION");
			expect(String(b.message)).toContain("混用");
			expect(srv.requests).toHaveLength(0);
		});
	});

	it("跨源 URL 在零请求下拒绝（同源校验是业务层判据，不是上游判据）", async () => {
		await withServer({ issues: [issue], comments: COMMENTS }, async (srv) => {
			const r = await callAttach({
				attachmentUrl: `http://evil.example${OK_URL}`,
				outputPath: "/mnt/tmp/pi-onedev-should-not-exist.bin",
			});
			expect(r.code).toBe("VALIDATION");
			expect(srv.requests).toHaveLength(0);
		});
	});
});
