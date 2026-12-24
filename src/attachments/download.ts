/**
 * 工单附件**下载落盘**（pi-onedev#192；决议 #187 Q1=B/Q3=A）。
 *
 * 分工是刻意的：字节只在 daemon 侧落盘（凭证只在 daemon，也不把 64 MiB 塞进 base64 帧）；
 * 本模块只做**搬运 + 校验 + 清理**：临时文件 → outputPath，默认不覆盖，成功后 sha256 入结果。
 *
 * 四条纪律：
 *  1. **默认不覆盖**：`outputPath` 已存在 ⇒ VALIDATION 且零下载（不是"下完再问要不要覆盖"）；
 *  2. `overwrite:true` 时才覆盖，且用 O_EXCL 语义处理竞态（并发同路径不静默写坏文件）；
 *  3. 临时文件**无论成败都清理**（daemon 那边 crash 的残留交给 TTL 清扫）；
 *  4. 落盘后复核字节数：搬运错了要在这一步暴露，而不是留给下游 digest 校验。
 */
import { constants } from "node:fs";
import { copyFile, lstat, rm, stat } from "node:fs/promises";
import * as path from "node:path";
import type { OneDevClient } from "../client.js";
import { OneDevError } from "../runtime/error.js";
import type { DownloadAttachmentParams, DownloadAttachmentResult } from "./types.js";
import { resolveAttachmentUrl } from "./url.js";

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

async function pathKind(target: string): Promise<"missing" | "file" | "other"> {
	try {
		const st = await lstat(target);
		return st.isFile() ? "file" : "other";
	} catch {
		return "missing";
	}
}

/** 目标父目录必须已存在（工具不替调用方猜目录结构，但也不静默创建错位置）。 */
async function assertParentDir(target: string): Promise<void> {
	const parent = path.dirname(target);
	try {
		const st = await stat(parent);
		if (!st.isDirectory())
			throw validation(
				`输出路径的父级不是目录：${parent}`,
				"outputPath 指向一个文件路径，父级必须是已存在的目录"
			);
	} catch (err) {
		if (err instanceof OneDevError) throw err;
		throw validation(
			`输出路径的父目录不存在：${parent}`,
			"先建好目录再下载（工具不会替你猜目录结构）；outputPath 必须是绝对或相对本进程的完整文件路径"
		);
	}
}

/** 校验 daemon 返回的临时路径确实在**本次下载目录**里（越界即拒绝，不 rm 任何东西）。 */
function tempDirOf(descriptorPath: string, root: string): string {
	const resolvedRoot = path.resolve(root);
	const file = path.resolve(descriptorPath);
	const dir = path.dirname(file);
	const rel = path.relative(resolvedRoot, dir);
	if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel))
		throw new OneDevError("daemon 返回的下载路径不在声明的临时根下，拒绝使用", undefined, false, {
			code: "UPSTREAM",
			hint: "daemon 与客户端版本不一致或临时根配置不同；重启 daemon 后重试（capability download.attachment）",
		});
	return dir;
}

export async function downloadIssueAttachment(
	cli: OneDevClient,
	params: DownloadAttachmentParams
): Promise<DownloadAttachmentResult> {
	// ① URL：同源 + 路径白名单（非法输入在任何 IO/网络之前就拒）
	const resolved = resolveAttachmentUrl(params.attachmentUrl, cli.server);
	if (params.outputPath.trim().length === 0)
		throw validation("outputPath 不能为空", "给一个完整的落盘文件路径");
	const outPath = path.resolve(params.outputPath);
	await assertParentDir(outPath);
	const kind = await pathKind(outPath);
	if (kind === "other")
		throw validation(`输出路径已存在且不是普通文件：${outPath}`, "目录/设备/符号链接不接受覆盖");
	if (kind === "file" && params.overwrite !== true) {
		throw validation(
			`目标文件已存在：${outPath}`,
			"默认不覆盖（防误写）；确认要覆盖请传 overwrite:true"
		);
	}
	const existed = kind === "file";
	// ② 字节：只从 daemon 拿描述（本进程不持有凭证，也不收字节）
	const descriptor = await cli.downloadSitePath(resolved.path);
	const tempDir = tempDirOf(descriptor.path, descriptor.root);
	try {
		if (existed) {
			await copyFile(descriptor.path, outPath);
		} else {
			// O_EXCL：并发同路径不静默覆盖（竞态下宁可失败也不写坏别人的文件）
			try {
				await copyFile(descriptor.path, outPath, constants.COPYFILE_EXCL);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "EEXIST")
					throw validation(
						`目标文件在下载期间被创建：${outPath}`,
						"默认不覆盖；确认要覆盖请传 overwrite:true"
					);
				throw err;
			}
		}
		const written = await stat(outPath);
		if (written.size !== descriptor.bytes)
			throw new OneDevError(
				`落盘字节数不一致（写入 ${written.size} != 下载 ${descriptor.bytes}）`,
				undefined,
				false,
				{ code: "UPSTREAM", hint: "磁盘/文件系统异常或 daemon 描述不实；重试一次并检查磁盘空间" }
			);
		return {
			path: outPath,
			bytes: descriptor.bytes,
			contentType: descriptor.contentType,
			sha256: descriptor.sha256,
			url: resolved.url,
			absoluteUrl: resolved.absoluteUrl,
			fileName: resolved.fileName,
			overwritten: existed,
		};
	} finally {
		// ③ 清理：本次下载的整个 uuid 目录（成功/失败都不留）。
		await rm(tempDir, { recursive: true, force: true });
	}
}
