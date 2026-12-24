/**
 * 附件 URL 解析（pi-onedev#192）：相对 / 同源绝对 → **站点路径**，并剥掉 query/hash。
 *
 * 🔴 为什么必须剥 query：OneDev 的下载 URL 会带 `authorization`（服务端加密的组授权 token）
 * 与 `v`（版本）。它们不该出现在插件输出、日志或证据里——PAT 已经足够。
 * 🔴 为什么只接受同源：`attachmentUrl` 来自 markdown（任何工单正文都能写），放行跨源就是把
 * daemon 手里的凭证交给任意站点。判据本体在 `runtime/download-path.ts`（与 daemon 共用）。
 */
import { downloadUrlFor, parseDownloadPath } from "../runtime/download-path.js";
import { OneDevError } from "../runtime/error.js";
import type { ResolvedAttachmentUrl } from "./types.js";

const HAS_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

export function resolveAttachmentUrl(raw: string, server: string): ResolvedAttachmentUrl {
	const trimmed = raw.trim();
	if (trimmed.length === 0)
		throw validation("attachmentUrl 不能为空", '先用 attachmentAction="list" 取回可用的附件 URL');
	let sitePath: string;
	if (HAS_SCHEME_RE.test(trimmed) || trimmed.startsWith("//")) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw validation(
				"attachmentUrl 不是合法的绝对 URL",
				"只接受 /~downloads/ 相对路径或同源绝对 URL（协议相对 // 形式会被拒绝）"
			);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
			throw validation(
				`attachmentUrl 只接受 http(s)（实际 ${parsed.protocol}）`,
				"javascript:/data: 之类的伪协议不是下载 URL"
			);
		let base: URL;
		try {
			base = new URL(server);
		} catch {
			throw validation(
				"账号 server 不是合法 URL",
				"检查 ~/.config/pi-onedev/config.json 的 server 字段"
			);
		}
		if (parsed.origin !== base.origin)
			throw validation(
				`attachmentUrl 与账号 server 不同源（${parsed.origin} ≠ ${base.origin}）`,
				"跨源下载会把 daemon 手里的凭证发给别的站点；只接受同源 URL"
			);
		// URL.pathname 保留百分号编码，且天然剥掉 ?query 与 #hash。
		sitePath = parsed.pathname;
	} else {
		const cut = trimmed.search(/[?#]/);
		const noQuery = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
		if (!noQuery.startsWith("/"))
			throw validation(
				"attachmentUrl 必须是 /~downloads/ 开头的站点相对路径或同源绝对 URL",
				'不要传裸文件名；请用 attachmentAction="list" 里的 url 字段'
			);
		sitePath = noQuery;
	}
	const parsedPath = parseDownloadPath(sitePath);
	return {
		path: parsedPath.path,
		url: parsedPath.path,
		absoluteUrl: downloadUrlFor(server, parsedPath.path),
		fileName: parsedPath.fileName,
		projectId: parsedPath.projectId,
		attachmentGroup: parsedPath.attachmentGroup,
	};
}
