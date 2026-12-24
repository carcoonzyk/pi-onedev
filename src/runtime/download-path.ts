/**
 * 附件下载路径白名单（pi-onedev#192）。
 *
 * 🔴 这份判据是**单一事实源**：daemon 的入站校验（protocol/validate.ts）、UDS 客户端、
 * Direct 客户端与业务层都调这里。任何一处自己写正则，路径白名单就会分裂成两套。
 *
 * 放行形状（服务端 `AttachmentResource` 的真实路由）：
 *   `/~downloads/projects/<digits>/attachments/<group>/<name>`
 *
 * 每段 `decodeURIComponent` 之后再判：`..` / 路径分隔符 / 控制字符一律拒。
 * 为什么解码后再判：`%2e%2e` 与 `%2F` 在服务端会被还原成 `..` 与 `/`，只判原文等于放行。
 * 为什么整段拒 `..`（而不是只拒整段等于 `..`）：服务端自己也用 `contains("..")` 拒附件名，
 * 客户端判据不能比服务端更宽。
 */
import { OneDevError } from "./error.js";

const DOWNLOAD_ROUTE_PREFIX = "/~downloads/projects/";

/** 站点路径的长度上限（防把超长正文塞进正则/日志）。 */
const MAX_DOWNLOAD_PATH_CHARS = 2048;

const PROJECT_ID_RE = /^[0-9]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 显式拒绝控制字符正是本判据的目的
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface SafeDownloadPath {
	/** 规范化后的站点相对路径（原样，未重新编码）。 */
	path: string;
	projectId: number;
	attachmentGroup: string;
	fileName: string;
}

function invalid(detail: string, hint?: string): OneDevError {
	return new OneDevError(`blocked unsafe download path: ${detail}`, undefined, true, {
		code: "VALIDATION",
		hint:
			hint ??
			"只接受 /~downloads/projects/<digits>/attachments/<group>/<name>（不带 query/fragment）",
	});
}

/** 单段：解码后拒绝 `..`、分隔符、控制字符与空段。 */
function decodeSegment(raw: string, label: string): string {
	if (raw.length === 0) throw invalid(`${label} 段为空`);
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw invalid(`${label} 段不是合法的百分号编码`);
	}
	if (decoded.length === 0) throw invalid(`${label} 段解码后为空`);
	if (decoded === "." || decoded === "..") throw invalid(`${label} 段是目录引用（"." / ".."）`);
	if (decoded.includes("..")) throw invalid(`${label} 段包含 ".."`);
	if (decoded.includes("/") || decoded.includes("\\"))
		throw invalid(`${label} 段解码后包含路径分隔符`);
	if (CONTROL_RE.test(decoded)) throw invalid(`${label} 段包含控制字符`);
	return decoded;
}

/** 解析并校验站点路径；非法输入一律 VALIDATION（不是"发出去再等 4xx"）。 */
export function parseDownloadPath(raw: string): SafeDownloadPath {
	if (typeof raw !== "string" || raw.length === 0) throw invalid("路径为空");
	if (raw.length > MAX_DOWNLOAD_PATH_CHARS)
		throw invalid(`路径过长（${raw.length} > ${MAX_DOWNLOAD_PATH_CHARS} 字符）`);
	if (CONTROL_RE.test(raw)) throw invalid("路径含控制字符");
	if (raw.includes("\\")) throw invalid("路径含反斜杠");
	if (raw.includes("?") || raw.includes("#"))
		throw invalid(
			"路径带 query/fragment（必须在调用前剥掉）",
			"OneDev 的下载 URL 会带 authorization/v 参数：剥掉再传，避免把授权 token 带进日志"
		);
	if (!raw.startsWith(DOWNLOAD_ROUTE_PREFIX))
		throw invalid(
			`不是 /~downloads/projects/ 路径（实际前缀 ${JSON.stringify(raw.slice(0, 24))}）`
		);
	const rest = raw.slice(DOWNLOAD_ROUTE_PREFIX.length);
	const segments = rest.split("/");
	if (segments.length !== 4)
		throw invalid(
			`前缀后应为 4 段（<projectId>/attachments/<group>/<name>），实际 ${segments.length} 段`
		);
	const [projectRaw, kind, groupRaw, nameRaw] = segments as [string, string, string, string];
	if (kind !== "attachments")
		throw invalid(`第三段必须是 "attachments"（实际 ${JSON.stringify(kind.slice(0, 24))}）`);
	if (!PROJECT_ID_RE.test(projectRaw)) throw invalid("projectId 段必须是纯数字");
	const projectId = Number(projectRaw);
	if (!Number.isSafeInteger(projectId) || projectId <= 0)
		throw invalid("projectId 必须是正的安全整数");
	const attachmentGroup = decodeSegment(groupRaw, "attachment-group");
	const fileName = decodeSegment(nameRaw, "attachment");
	return { path: raw, projectId, attachmentGroup, fileName };
}

/** 唯一出口：返回规范化后的站点路径（或在非法时抛 VALIDATION）。 */
export function assertSafeDownloadPath(raw: string): string {
	return parseDownloadPath(raw).path;
}

/** 非抛异常形态（扫描 markdown 时先分类：合法引用 vs invalidRefs）。 */
export function isDownloadPath(raw: string): boolean {
	try {
		parseDownloadPath(raw);
		return true;
	} catch {
		return false;
	}
}

/** server + 站点路径，并复核最终 URL 仍在账号 server 的同源上（纵深防御）。 */
export function downloadUrlFor(server: string, raw: string): string {
	const path = assertSafeDownloadPath(raw);
	const base = new URL(server);
	const full = `${server}${path}`;
	let parsed: URL;
	try {
		parsed = new URL(full);
	} catch {
		throw invalid("拼装出的下载 URL 不可解析");
	}
	if (parsed.origin !== base.origin) throw invalid("下载 URL 与账号 server 不同源");
	return full;
}
