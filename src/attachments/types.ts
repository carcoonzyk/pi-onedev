/** 附件业务层的共享类型（pi-onedev#192）。 */

export interface ResolvedAttachmentUrl {
	/** 站点相对路径（已剥 query / hash，已过共享路径白名单）。 */
	path: string;
	/** 相对 URL（写进 markdown 的那个形状）。 */
	url: string;
	/** server + path。 */
	absoluteUrl: string;
	fileName: string;
	projectId: number;
	attachmentGroup: string;
}

export interface ListAttachmentsParams {
	ref: string;
	defaultProject?: string;
}

export interface ListedAttachment {
	name: string;
	url: string;
	absoluteUrl: string;
	/** "description" 或 "comment:<id>"（去重后按出现顺序）。 */
	referencedBy: string[];
}

export interface InvalidAttachmentRef {
	/** 被拒绝的原文片段（有界）。 */
	ref: string;
	reason: string;
	source: string;
}

export interface ListAttachmentsResult {
	ref: string;
	number: number;
	id: number;
	projectId: number | null;
	attachmentGroup: string | null;
	coverage: "markdown-referenced";
	maybeUnlisted: true;
	attachments: ListedAttachment[];
	invalidRefs: InvalidAttachmentRef[];
	total: number;
	scanned: { description: boolean; comments: number };
}

export interface DownloadAttachmentParams {
	attachmentUrl: string;
	outputPath: string;
	overwrite?: boolean;
}

export interface DownloadAttachmentResult {
	path: string;
	bytes: number;
	contentType: string | null;
	sha256: string;
	url: string;
	absoluteUrl: string;
	fileName: string;
	overwritten: boolean;
}
