/**
 * Foolproof error translation (Issue #4).
 * Keeps tool prompts cheap: all human-friendly messages live in code, not in
 * system prompts. Every OneDev raw error is mapped to a concise Chinese hint
 * with an actionable fix.
 */

import { OneDevError } from "./client.js";

/** Translate a raw OneDev/HTTP error into a foolproof human message. */
export function translateError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	const status = err instanceof OneDevError ? err.status : undefined;

	// Link spec 1:N cardinality (most common pitfall)
	if (
		raw.includes("Opposite side of link spec is not multiple") ||
		(raw.includes("already linked") && raw.includes("link spec"))
	) {
		return `该工单已有一个父节点(Sub Issues 1:N)，一个子工单只能归属一个父工单。阻塞/依赖请用 Related(2) 或 Blocks(3)，不要用 Sub Issues(1)。原始错误: ${truncate(raw, 180)}`;
	}
	if (raw.includes("cannot link an issue to itself")) {
		return "不能将工单链接到自身：source 与 target 不能相同";
	}
	// Auth
	if (status === 401 || raw.includes("HTTP 401") || raw.includes("unauthorized")) {
		return `认证失败：PAT 无效/过期或账号错误。请检查 ~/.config/pi-onedev/config.json 的 token（权限 0600）或 PI_ONEDEV_TOKEN / PI_ONEDEV_SERVER。原始错误: ${truncate(raw, 180)}`;
	}
	// 404 project / issue
	if (status === 404 || raw.includes("HTTP 404")) {
		if (raw.toLowerCase().includes("project")) {
			return `项目未找到：请检查 project 路径是否正确。OneDev 使用扁平路径（flat projectPath，如 "a/b/c"），不是 Gitea 的 owner/repo 缩写；确保路径完整且大小写一致。原始错误: ${truncate(raw, 200)}`;
		}
		if (raw.toLowerCase().includes("issue")) {
			return `工单未找到：请检查引用格式 "projectPath#number"（如 "my-group/my-project#12"），确认项目路径与编号正确。原始错误: ${truncate(raw, 200)}`;
		}
		return `资源未找到(404)：${truncate(raw, 240)}`;
	}
	// 403
	if (status === 403 || raw.includes("HTTP 403")) {
		return `权限不足(403)：当前 PAT/账号无此操作权限，请检查 OneDev 项目角色与组成员。原始错误: ${truncate(raw, 200)}`;
	}
	// 400 validation / duplicate project
	if (status === 400 || raw.includes("HTTP 400")) {
		if (raw.toLowerCase().includes("already exists") || raw.toLowerCase().includes("duplicate")) {
			return `已存在同名项目/资源：名称冲突，请换一个名称或直接使用现有项目。原始错误: ${truncate(raw, 200)}`;
		}
		if (raw.toLowerCase().includes("validation")) {
			return `参数校验失败(400)：${truncate(raw, 240)}`;
		}
		return `请求错误(400)：${truncate(raw, 240)}`;
	}
	// Invalid issue ref
	if (raw.includes("invalid issue reference")) {
		return `${raw} — 正确格式为 "projectPath#number"、"#number" 或 "number"（后两者需配合 project 参数）`;
	}
	// Unsafe path blocked
	if (raw.includes("blocked unsafe API path") || raw.includes("blocked outbound URL")) {
		return `内部安全拦截：${truncate(raw, 240)}（如误判请报告）`;
	}
	// Plain "project ... not found" (resolveProject without HTTP status)
	if (raw.includes('project "') && raw.includes("not found")) {
		return `项目未找到：请检查 project 路径是否正确。OneDev 使用扁平路径（flat projectPath，如 "a/b/c"），不是 Gitea 的 owner/repo 缩写；确保路径完整且大小写一致。原始错误: ${truncate(raw, 200)}`;
	}
	if (raw.includes("issue") && raw.includes("not found")) {
		return `工单未找到：请检查引用格式 "projectPath#number"（如 "my-group/my-project#12"），确认项目路径与编号正确。原始错误: ${truncate(raw, 200)}`;
	}
	// Generic OneDevError with HTTP status
	if (status !== undefined) {
		return `OneDev 请求失败(HTTP ${status})：${truncate(raw, 280)}`;
	}
	return raw;
}

function truncate(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** Wrap an async op, rethrowing with a translated message as OneDevError. */
export async function withFoolproof<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		const msg = translateError(err);
		// Preserve original status when available for callers that branch on it
		const status = err instanceof OneDevError ? err.status : undefined;
		throw new OneDevError(msg, status);
	}
}
