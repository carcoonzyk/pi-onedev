/**
 * 工单**附件上传**（pi-onedev#64）：
 * `POST /issues/{id}/attachments/{preferredAttachmentName}`，`content-type: application/octet-stream`，
 * 请求体是**原始字节流**（服务端参数是 `InputStream`），响应体是**裸文本 URL**。
 *
 * 一手事实（server-core `IssueResource.uploadAttachment` + `DefaultAttachmentService`）：
 *   - 权限：`canModifyIssue`（不是 canAccessIssue）；
 *   - 落盘名：服务端把 `..` 换成 `-`，同名自动加 `_2` 后缀，**以响应 URL 里的名字为准**；
 *   - 响应 URL：`/~downloads/projects/{projectId}/attachments/{issueUUID}/{name}`
 *     （相对站点根，可直接塞进 markdown `![](url)`）；
 *   - 大小上限由实例 `performanceSetting.maxUploadFileSize`（MB）决定，**无公开只读端点**，
 *     所以客户端只做防 OOM 的粗护栏，真正的拒绝交给服务端。
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { type OneDevClient, OneDevError } from "./client.js";
import { translateError } from "./errors.js";
import { issueOpBrief, resolveIssue } from "./issues.js";

/** 客户端粗护栏（防一次 readFile 把宿主内存打爆）；服务端上限以实例配置为准。 */
export const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

/** 图片扩展名（决定 markdown 用 `![]()` 还是 `[]()`）。 */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);

/**
 * 路径段编码：`encodeURIComponent` 之后再把 `!'()*` 也百分号化。
 * 客户端出站路径白名单是 `[A-Za-z0-9\-._~/%]`，而 `encodeURIComponent` 恰好**不编码**
 * 这 5 个字符——不补这一步，文件名 "报告 (1).png" 会直接被自家安全拦截拒发。
 */
export function encodePathSegment(segment: string): string {
	return encodeURIComponent(segment).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
}

function validation(message: string, hint?: string): OneDevError {
	return new OneDevError(message, undefined, true, {
		code: "VALIDATION",
		hint:
			hint ??
			"附件名取 basename，或显式传 attachmentName（不含 / \\ .. 与控制字符）；路径请确认文件存在",
	});
}

/** 上传前校验文件名（拒绝会让服务端拼出非法路径/覆盖语义的输入）。 */
export function validateAttachmentName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length === 0) throw validation("附件名不能为空");
	if (trimmed.length > 200) throw validation(`附件名过长（${trimmed.length} > 200 字符）`);
	if (trimmed.includes("/") || trimmed.includes("\\"))
		throw validation(`附件名不能包含路径分隔符：${JSON.stringify(trimmed)}`);
	if (trimmed.includes("..")) throw validation(`附件名不能包含 ".."：${JSON.stringify(trimmed)}`);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 显式拒绝控制字符正是本函数的目的
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw validation("附件名不能包含控制字符");
	return trimmed;
}

/** URL → markdown 片段（图片给 `![]()`，其余给 `[]()`）。 */
export function markdownForAttachment(url: string, name: string): string {
	const ext = name.includes(".") ? (name.split(".").pop()?.toLowerCase() ?? "") : "";
	const label = name.replace(/[[\]]/g, "");
	return IMAGE_EXTENSIONS.has(ext) ? `![${label}](${url})` : `[${label}](${url})`;
}

export interface UploadAttachmentParams {
	ref: string;
	/** 本地文件绝对/相对路径。 */
	filePath: string;
	/** 覆盖上传名（默认取 basename）。 */
	name?: string;
	defaultProject?: string;
}

export interface UploadAttachmentResult {
	ref: string;
	number: number;
	id: number;
	attachmentName: string;
	/** 服务端返回的**相对** URL（可直接写进 markdown）。 */
	url: string;
	/** `server + url`（跨端查阅用）。 */
	absoluteUrl: string;
	bytes: number;
	/** 现成的 markdown 片段。 */
	markdown: string;
}

/** 从服务端返回的下载 URL 里取真名（服务端同名会改写为 `name_2.ext`）。 */
function nameFromUrl(url: string, fallback: string): string {
	const segment = url
		.split("/")
		.filter((p) => p.length > 0)
		.pop();
	if (!segment) return fallback;
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/** 上传本地文件到工单，返回可直接引用的相对 URL。 */
export async function uploadIssueAttachment(
	cli: OneDevClient,
	params: UploadAttachmentParams
): Promise<UploadAttachmentResult> {
	// 入参校验在任何 HTTP 之前（文件名非法 ⇒ 零请求）
	const name = validateAttachmentName(params.name?.trim() || basename(params.filePath));
	let bytes: Buffer;
	try {
		bytes = await readFile(params.filePath);
	} catch (err) {
		throw validation(
			`读取附件失败：${(err as Error).message}`,
			"filePath 必须是本机可读文件的路径（本工具不做远程抓取）"
		);
	}
	if (bytes.length > MAX_ATTACHMENT_BYTES)
		throw validation(
			`附件过大（${bytes.length} > ${MAX_ATTACHMENT_BYTES} 字节的客户端护栏）`,
			"大文件请先压缩，或确认实例 performanceSetting.maxUploadFileSize 后分段上传"
		);
	try {
		const wire = await resolveIssue(cli, params.ref, params.defaultProject);
		const op = await issueOpBrief(cli, wire, { projectPath: params.defaultProject });
		const url = await cli.request(
			"POST",
			`/issues/${wire.id}/attachments/${encodePathSegment(name)}`,
			{
				body: bytes,
				contentType: "application/octet-stream",
			}
		);
		if (typeof url !== "string" || !url.startsWith("/~downloads/"))
			throw new OneDevError(
				`附件端点未返回下载 URL（实际 ${JSON.stringify(String(url).slice(0, 120))}）`,
				undefined,
				true,
				{
					code: "UPSTREAM",
					hint: "服务端契约变化：uploadAttachment 应回裸文本 /~downloads/... URL；请核对实例版本",
				}
			);
		const attachmentName = nameFromUrl(url, name);
		return {
			ref: op.ref,
			number: op.number,
			id: op.id ?? wire.id,
			attachmentName,
			url,
			absoluteUrl: `${cli.server}${url}`,
			bytes: bytes.length,
			markdown: markdownForAttachment(url, attachmentName),
		};
	} catch (err) {
		if (err instanceof OneDevError) throw err;
		throw new OneDevError(translateError(err), (err as { status?: number })?.status, true);
	}
}
