/**
 * 附件复制引擎（pi-onedev#195 / 194b）：源工单附件 → 目标工单 attachment group。
 *
 * 契约（#189 §5 + #194 §3/§4）：
 *   1. 下载走 #192 的 `downloadIssueAttachment`（daemon 落盘），上传走 #190 的
 *      `POST /issues/{id}/attachments/{name}`（同名由服务端加 `_2`，以响应 URL 为准）；
 *   2. **单个附件失败不中断迁移**：该处保留源 URL 并记进 `failures`；
 *   3. URL 必须在**评论/正文写入之前**算好（否则只能事后编辑已发布的评论）；
 *   4. 跨项目时先复制进目标 issue group 再改 URL —— 否则目标项目的读者打不开。
 *
 * 本模块不发自己的 HTTP 形态：下载/上传都复用 `src/attachments/*`（只读复用，不改它）。
 */
import * as nodePath from "node:path";

import { downloadIssueAttachment } from "../attachments/download.js";
import { listIssueAttachments } from "../attachments/list.js";
import { uploadIssueAttachment } from "../attachments/upload.js";
import type { OneDevClient } from "../client.js";
import type { AttachmentCopyResult, AttachmentUrlMapping } from "./apply-types.js";

export type { AttachmentCopyResult, AttachmentUrlMapping } from "./apply-types.js";

export interface CopyAttachmentsParams {
	sourceRef: string;
	targetRef: string;
	/** 下载中转目录（调用方创建并清理；本模块不猜路径）。 */
	workDir: string;
	include: boolean;
	defaultProject?: string;
	/** 只复制被这些来源引用的附件（comment scope 用）。 */
	keep?: (referencedBy: readonly string[]) => boolean;
}

interface TargetAttachmentCopy {
	sourceRef: string;
	targetRef: string;
}

export interface CopyAllAttachmentsParams {
	targets: readonly TargetAttachmentCopy[];
	workDir: string;
	include: boolean;
	defaultProject?: string;
}

const SAFE_NAME_RE = /[^A-Za-z0-9._-]+/g;

function localName(index: number, name: string): string {
	const base = name.replace(SAFE_NAME_RE, "_").slice(-80);
	return `${String(index)}-${base.length === 0 ? "attachment" : base}`;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 逐条复制；失败只记录，绝不让一条附件弄死整次迁移。 */
export async function copyIssueAttachments(
	cli: OneDevClient,
	params: CopyAttachmentsParams
): Promise<AttachmentCopyResult> {
	if (!params.include) {
		return {
			included: false,
			requested: 0,
			copied: 0,
			failed: 0,
			failures: [],
			urlMap: [],
			listed: false,
		};
	}
	let listed: Awaited<ReturnType<typeof listIssueAttachments>>;
	try {
		listed = await listIssueAttachments(cli, {
			ref: params.sourceRef,
			...(params.defaultProject === undefined ? {} : { defaultProject: params.defaultProject }),
		});
	} catch (err) {
		return {
			included: true,
			requested: 0,
			copied: 0,
			failed: 1,
			failures: [{ name: "", url: "", stage: "list", error: errorText(err) }],
			urlMap: [],
			listed: false,
		};
	}
	const items = listed.attachments.filter((a) =>
		params.keep === undefined ? true : params.keep(a.referencedBy)
	);
	const out: AttachmentCopyResult = {
		included: true,
		requested: items.length,
		copied: 0,
		failed: 0,
		failures: [],
		urlMap: [],
		listed: true,
	};
	for (const [index, item] of items.entries()) {
		const localPath = nodePath.join(params.workDir, localName(index, item.name));
		let downloaded: Awaited<ReturnType<typeof downloadIssueAttachment>>;
		try {
			downloaded = await downloadIssueAttachment(cli, {
				attachmentUrl: item.url,
				outputPath: localPath,
				overwrite: true,
			});
		} catch (err) {
			out.failed += 1;
			out.failures.push({
				name: item.name,
				url: item.url,
				stage: "download",
				error: errorText(err),
			});
			continue;
		}
		try {
			const uploaded = await uploadIssueAttachment(cli, {
				ref: params.targetRef,
				filePath: downloaded.path,
				name: item.name,
			});
			out.copied += 1;
			out.urlMap.push({ name: uploaded.attachmentName, oldUrl: item.url, newUrl: uploaded.url });
		} catch (err) {
			out.failed += 1;
			out.failures.push({ name: item.name, url: item.url, stage: "upload", error: errorText(err) });
		}
	}
	return out;
}

/** 多张源单的附件复制合并成一份结果（失败逐条累加，不相互中断）。 */
export async function copyAttachmentsForTargets(
	cli: OneDevClient,
	params: CopyAllAttachmentsParams
): Promise<AttachmentCopyResult> {
	const results: AttachmentCopyResult[] = [];
	for (const t of params.targets)
		results.push(
			await copyIssueAttachments(cli, {
				sourceRef: t.sourceRef,
				targetRef: t.targetRef,
				workDir: params.workDir,
				include: params.include,
				...(params.defaultProject === undefined ? {} : { defaultProject: params.defaultProject }),
			})
		);
	const first = results[0];
	if (first === undefined)
		return {
			included: false,
			requested: 0,
			copied: 0,
			failed: 0,
			failures: [],
			urlMap: [],
			listed: false,
		};
	if (results.length === 1) return first;
	return {
		included: first.included,
		requested: results.reduce((n, r) => n + r.requested, 0),
		copied: results.reduce((n, r) => n + r.copied, 0),
		failed: results.reduce((n, r) => n + r.failed, 0),
		failures: results.flatMap((r) => r.failures),
		urlMap: results.flatMap((r) => r.urlMap),
		listed: results.every((r) => r.listed),
	};
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 把正文/评论里的源附件 URL 换成目标 URL。
 *
 * 源 URL 可能带 `?authorization=…&v=…`（markdown 里复制出来的形态）⇒ 匹配时吃下 query，
 * 替换成**无 query** 的目标相对 URL（query 是服务端的授权参数，重写后没有意义）。
 */
export function rewriteAttachmentUrls(
	text: string,
	urlMap: readonly AttachmentUrlMapping[]
): string {
	let out = text;
	for (const mapping of urlMap) {
		const re = new RegExp(`${escapeRegExp(mapping.oldUrl)}(?:\\?[^\\s)"'>\\]]*)?`, "g");
		out = out.replace(re, mapping.newUrl);
	}
	return out;
}
