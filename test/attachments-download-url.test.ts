/**
 * 判据：附件下载的**路径白名单**（pi-onedev#192；决议 #187 Q3=A）。
 *
 * 为什么这一面必须逐条钉住：白名单是**唯一**阻止「把站点路径当自由 URL 用」的判据，
 * 而它的输入来自 markdown（任何工单正文/评论都能写）。每条负样本都是一个真实逃逸形态：
 * `..`（越界到别的附件组）、编码 `..`、`%2F`（编码后的路径分隔符）、控制字符（日志/终端注入）、
 * 非 digits 的 projectId、错段数、query（服务端 `authorization` token 会被带进日志）、跨源绝对 URL。
 */
import { describe, expect, it } from "vitest";
import { resolveAttachmentUrl } from "../src/attachments/url.js";
import {
	assertSafeDownloadPath,
	downloadUrlFor,
	isDownloadPath,
	parseDownloadPath,
} from "../src/runtime/download-path.js";
import { hasCode } from "./support/error-codes.js";

const SERVER = "http://127.0.0.1:4321";
const OK = "/~downloads/projects/11/attachments/uuid-1404/report%20(1).png";

/** 断言被拒绝且**结构化码**是 VALIDATION（不是「碰巧抛了个 Error」）。 */
function expectRejected(fn: () => unknown, label: string): void {
	try {
		fn();
	} catch (err) {
		expect(hasCode(err, "VALIDATION"), label).toBe(true);
		return;
	}
	throw new Error(`expected rejection: ${label}`);
}

describe("#192 下载路径白名单：只放行 /~downloads/projects/<digits>/attachments/<seg>/<seg>", () => {
	it("正样本：段解析 + 原样返回 + 同源绝对 URL", () => {
		const parsed = parseDownloadPath(OK);
		expect(parsed.path).toBe(OK);
		expect(parsed.projectId).toBe(11);
		expect(parsed.attachmentGroup).toBe("uuid-1404");
		expect(parsed.fileName).toBe("report (1).png");
		expect(assertSafeDownloadPath(OK)).toBe(OK);
		expect(isDownloadPath(OK)).toBe(true);
		expect(downloadUrlFor(SERVER, OK)).toBe(SERVER + OK);
	});

	it("负样本：越界/编码/控制字符/非法前缀全部 VALIDATION", () => {
		const bad: [string, string][] = [
			["empty", ""],
			["api prefix", "/~api/issues/1"],
			["wrong first segment", "/~downloads/attachments/11/a/b"],
			["non-digit projectId", "/~downloads/projects/abc/attachments/a/b"],
			["zero projectId", "/~downloads/projects/0/attachments/a/b"],
			["missing attachments segment", "/~downloads/projects/11/wrong/a/b"],
			["too few segments", "/~downloads/projects/11/attachments/a"],
			["too many segments", "/~downloads/projects/11/attachments/a/b/c"],
			["dotdot segment", "/~downloads/projects/11/attachments/../b"],
			["encoded dotdot", "/~downloads/projects/11/attachments/%2e%2e/b"],
			["encoded slash", "/~downloads/projects/11/attachments/a%2Fb/c"],
			["raw backslash", "/~downloads/projects/11/attachments/a\\b/c"],
			["control char", "/~downloads/projects/11/attachments/a/b\u0007"],
			["query smuggling", "/~downloads/projects/11/attachments/a/b?authorization=zzz"],
			["hash smuggling", "/~downloads/projects/11/attachments/a/b#x"],
			["protocol relative", "//evil.example/~downloads/projects/11/attachments/a/b"],
			["absolute url", "http://evil.example/~downloads/projects/11/attachments/a/b"],
			["dot name", "/~downloads/projects/11/attachments/a/."],
			["empty name", "/~downloads/projects/11/attachments/a/"],
		];
		for (const [label, raw] of bad) expectRejected(() => parseDownloadPath(raw), label);
		expect(isDownloadPath(bad[3][1])).toBe(false);
	});

	it("同源校验：相对 / 同源绝对接受，跨源与伪协议拒绝", () => {
		const rel = resolveAttachmentUrl(OK, SERVER);
		expect(rel.path).toBe(OK);
		expect(rel.url).toBe(OK);
		expect(rel.absoluteUrl).toBe(SERVER + OK);
		expect(rel.fileName).toBe("report (1).png");
		expect(rel.attachmentGroup).toBe("uuid-1404");

		const abs = resolveAttachmentUrl(SERVER + OK, SERVER);
		expect(abs.path).toBe(OK);

		for (const [label, raw] of [
			["cross origin", `http://evil.example${OK}`],
			["other port", `http://127.0.0.1:1${OK}`],
			["javascript", "javascript:alert(1)"],
			["data", "data:text/plain;base64,QQ=="],
			["other route", `${SERVER}/~api/issues/1`],
		] as [string, string][])
			expectRejected(() => resolveAttachmentUrl(raw, SERVER), label);
	});

	it("剥 query：authorization / v 不得进入输出（日志与证据里都不该出现）", () => {
		const withQuery = `${SERVER + OK}?v=3&authorization=c2VjcmV0`;
		const r = resolveAttachmentUrl(withQuery, SERVER);
		expect(r.url).toBe(OK);
		expect(r.absoluteUrl).not.toContain("authorization");
		expect(JSON.stringify(r)).not.toContain("c2VjcmV0");
	});
});
