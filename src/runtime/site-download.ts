/**
 * 站点文件落盘下载的**唯一实现**（pi-onedev#192）。
 *
 * daemon 与 Direct 客户端**共用**这一份：64 MiB 上限、sha256、TTL 清扫、临时根/权限、
 * 超限清理都只有一处判据。为什么必须共用：这条通道的三种失败形态（声明超大、流式超大、
 * 半途断开）都要**清理临时文件**，两份实现必然有一份忘记清理，而忘记清理在测试里不可见。
 *
 * 三条硬约束：
 *  1. 上限先按 `content-length` 预检，再在写入中计数（服务端可以撒谎或省略）；
 *  2. 超限/失败一律删掉本次下载目录，绝不留下半截文件；
 *  3. 临时根 0700、per-download 目录 0700、文件 0600（别人的工单附件不该被同机用户读）。
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { SiteDownloadResult } from "./contract.js";
import { downloadUrlFor, parseDownloadPath } from "./download-path.js";
import { OneDevError } from "./error.js";
import type { HttpTransport, TransportResponse } from "./transport.js";

export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
export const DOWNLOAD_TTL_MS = 60 * 60 * 1000;
const DOWNLOAD_ROOT_DIRNAME = "pi-onedev-downloads";
// biome-ignore lint/suspicious/noControlCharactersInRegex: 显式拒绝控制字符正是本判据的目的
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface SiteDownloadRequest {
	/** 账号 server 基址（同源校验的锚点）。 */
	server: string;
	/** 站点路径（本实现自己再跑一遍白名单：落盘实现不信任任何调用方）。 */
	sitePath: string;
	headers: Record<string, string>;
	transport?: HttpTransport;
	signal?: AbortSignal;
	/** 临时根（默认 resolveDownloadRoot()；测试注入）。 */
	root?: string;
	now?: () => number;
	maxBytes?: number;
}

function validation(message: string, hint: string): OneDevError {
	return new OneDevError(message, undefined, true, { code: "VALIDATION", hint });
}

/** 临时根：绝对路径 env 覆盖（运维/测试），否则 `<tmpdir>/pi-onedev-downloads`。 */
export function resolveDownloadRoot(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_ONEDEV_DOWNLOAD_ROOT?.trim();
	// 相对路径不接受：cwd 一变就换了个目录，临时文件也就换了个"看不见"的地方。
	if (override !== undefined && override.length > 0 && path.isAbsolute(override))
		return path.resolve(override);
	return path.join(tmpdir(), DOWNLOAD_ROOT_DIRNAME);
}

/**
 * TTL 清扫：删掉 `ttlMs` 之前（按 mtime）的条目。daemon 启动时一次 + 每次下载前一次。
 * 缺目录不算错（第一次下载前根还不存在）。
 */
export async function sweepDownloadRoot(
	root: string,
	opts: { ttlMs?: number; now?: number } = {}
): Promise<{ removed: number; kept: number }> {
	const ttlMs = opts.ttlMs ?? DOWNLOAD_TTL_MS;
	const now = opts.now ?? Date.now();
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return { removed: 0, kept: 0 };
	}
	let removed = 0;
	let kept = 0;
	for (const name of names) {
		const full = path.join(root, name);
		let mtimeMs: number;
		try {
			// lstat：绝不跟随符号链接（跟随会把"清扫"变成"删别人的目录"）。
			mtimeMs = (await lstat(full)).mtimeMs;
		} catch {
			continue;
		}
		if (now - mtimeMs >= ttlMs) {
			await rm(full, { recursive: true, force: true });
			removed += 1;
		} else {
			kept += 1;
		}
	}
	return { removed, kept };
}

/** 文件名：只取站点路径最后一段（解码后 basename），拒绝控制字符与空名。 */
function fileNameOf(sitePath: string): string {
	const last = sitePath.split("/").pop() ?? "";
	let decoded = last;
	try {
		decoded = decodeURIComponent(last);
	} catch {
		// 保留原文：路径白名单已在调用前拒绝非法编码，这里只是防御。
	}
	const name = path.basename(decoded).replace(CONTROL_RE, "");
	return name.length > 0 && name !== "." && name !== ".." ? name : "download.bin";
}

interface ChunkReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): Promise<void>;
}

/**
 * 取流式正文读取器。
 *
 * SAFETY: 传输端口的 `body` 只声明了 `cancel`（仓库其余部分从不增量读字节），但 Node 的
 * 全局 fetch 与 undici 的 Response 返回的都是 web ReadableStream —— 运行时一定有 `getReader`。
 * 读不到时退回 `arrayBuffer()` 一次性读（限额仍然在写盘前判），于是"测试替身没有流"
 * 不会变成"跳过限额"。
 */
function readerOf(res: TransportResponse): ChunkReader | null {
	// SAFETY: 传输端口只声明了 body.cancel，但 Node 的全局 fetch 与 undici 返回的都是 web
	// ReadableStream（运行时一定有 getReader）；读不到时退回 arrayBuffer()，限额判据不降级。
	const body = res.body as unknown as { getReader?: () => ChunkReader } | null;
	if (body !== null && typeof body.getReader === "function") return body.getReader();
	return null;
}

async function fetchDownload(req: SiteDownloadRequest): Promise<TransportResponse> {
	// 🔴 出站 URL 的**唯一成形点**：白名单 + 同源校验都在 downloadUrlFor 里（与 daemon 入站
	// 校验、UDS 客户端共用同一份实现）。任何调用方传进来的站点路径都在这里被再判一次。
	const url = downloadUrlFor(req.server, req.sitePath);
	const init = { method: "GET", headers: req.headers, signal: req.signal };
	if (req.transport !== undefined) return req.transport.fetch(url, init);
	// SAFETY: 全局 Response 结构上满足 TransportResponse（升 in-process 路径的唯一桥接点）。
	return (await fetch(url, init)) as unknown as TransportResponse;
}

function statusError(status: number, statusText: string, snippet: string): OneDevError {
	const detail = snippet.length > 0 ? snippet : statusText;
	return new OneDevError(`HTTP ${status}: ${detail}`, status, false);
}

/**
 * 读到本地文件的全部字节并算 sha256；超限**立即中止**（不是收完再判）。
 */
async function writeBody(
	res: TransportResponse,
	target: string,
	maxBytes: number
): Promise<{ bytes: number; sha256: string }> {
	const hash = createHash("sha256");
	const handle = await open(target, "wx", 0o600);
	let bytes = 0;
	try {
		const reader = readerOf(res);
		if (reader !== null) {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value === undefined || value.byteLength === 0) continue;
				bytes += value.byteLength;
				if (bytes > maxBytes) {
					// 中止 + 排空：读者不取消，上游会把剩下几十兆继续灌进来。
					await reader.cancel(new Error("download exceeds the client-side limit")).catch(() => {
						// 取消失败不影响判据：下面照样抛错并清理。
					});
					throw tooLarge(bytes, maxBytes);
				}
				hash.update(value);
				await handle.write(value);
			}
		} else {
			const buffer = Buffer.from(await res.arrayBuffer());
			if (buffer.length > maxBytes) throw tooLarge(buffer.length, maxBytes);
			bytes = buffer.length;
			hash.update(buffer);
			await handle.write(buffer);
		}
	} finally {
		await handle.close();
	}
	return { bytes, sha256: hash.digest("hex") };
}

function tooLarge(seen: number, maxBytes: number): OneDevError {
	return validation(
		`attachment exceeds the ${maxBytes}-byte client-side download limit (saw ${seen} bytes)`,
		"大文件请到 OneDev 页面直接下载；64 MiB 是客户端护栏（写盘前 + 写入中两处判据），不是服务端上限"
	);
}

/**
 * 下载到临时根并返回**文件描述**（字节从不跨境）。失败/超限一律删掉本次下载目录。
 */
export async function downloadSiteFile(req: SiteDownloadRequest): Promise<SiteDownloadResult> {
	// 早失败：非法站点路径在**任何 IO/网络之前**就拒（临时根都不建）。
	const sitePath = parseDownloadPath(req.sitePath).path;
	const maxBytes = req.maxBytes ?? MAX_DOWNLOAD_BYTES;
	const root = req.root ?? resolveDownloadRoot();
	await mkdir(root, { recursive: true, mode: 0o700 });
	// umask 不得放宽临时根的权限：别人的工单附件不该被同机其它用户读。
	chmodSync(root, 0o700);
	// 每次下载前清扫 1h 前的残留（崩溃进程不会自己收拾）。
	await sweepDownloadRoot(root, {
		ttlMs: DOWNLOAD_TTL_MS,
		...(req.now === undefined ? {} : { now: req.now() }),
	});
	const fileName = fileNameOf(sitePath);
	const dir = path.join(root, randomUUID());
	await mkdir(dir, { mode: 0o700 });
	const target = path.join(dir, fileName);
	try {
		const res = await fetchDownload(req);
		if (!res.ok) {
			const snippet = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
			throw statusError(res.status, res.statusText, snippet);
		}
		const declared = Number(res.headers.get("content-length"));
		if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge(declared, maxBytes);
		const contentType = res.headers.get("content-type");
		const { bytes, sha256 } = await writeBody(res, target, maxBytes);
		return {
			path: target,
			root: path.resolve(root),
			bytes,
			contentType: contentType === null || contentType.length === 0 ? null : contentType,
			sha256,
			fileName,
		};
	} catch (err) {
		await rm(dir, { recursive: true, force: true });
		throw err;
	}
}

/** 落盘描述的**结构校验**（UDS 回来的 JSON 是未知输入：字段类型 + path 必须真的在 root 下）。 */
export function assertDownloadResult(value: unknown): SiteDownloadResult {
	if (typeof value !== "object" || value === null)
		throw protocolInvalid("daemon returned no download descriptor");
	const raw = value as Record<string, unknown>;
	const path0 = raw.path;
	const root0 = raw.root;
	const bytes = raw.bytes;
	const sha256 = raw.sha256;
	const fileName = raw.fileName;
	const contentType = raw.contentType;
	if (typeof path0 !== "string" || typeof root0 !== "string")
		throw protocolInvalid("download descriptor must carry string path/root");
	if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
		throw protocolInvalid("download descriptor bytes must be a non-negative integer");
	if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
		throw protocolInvalid("download descriptor sha256 must be 64 lowercase hex chars");
	if (typeof fileName !== "string" || fileName.length === 0)
		throw protocolInvalid("download descriptor fileName must be a non-empty string");
	if (contentType !== null && typeof contentType !== "string")
		throw protocolInvalid("download descriptor contentType must be string|null");
	const root = path.resolve(root0);
	const filePath = path.resolve(path0);
	const rel = path.relative(root, filePath);
	if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel))
		throw protocolInvalid("download descriptor path escapes its declared root");
	return {
		path: filePath,
		root,
		bytes,
		contentType: contentType === null ? null : (contentType as string),
		sha256,
		fileName,
	};
}

function protocolInvalid(detail: string): OneDevError {
	return new OneDevError(`invalid download descriptor: ${detail}`, undefined, false, {
		code: "UPSTREAM",
		hint: "daemon 与客户端的 download op 契约不一致：确认两侧版本一致（capability download.attachment）",
	});
}
