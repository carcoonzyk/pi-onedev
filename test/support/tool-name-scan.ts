/**
 * `onedev_*` 工具名的**扫描算子**（文档面守卫共用；`pi-onedev#214` 扩域时从
 * `docs-tool-names.guard.test.ts` 抽出）。
 *
 * 抽出的唯一理由：扫描域扩到 `skills/pi-onedev/**`（`#214` 硬改名后 SKILL 速查表仍教
 * `onedev_ready` / `onedev_act`）后，两份守卫判的是**同一个抽取面**。抽成一个模块，
 * 正则/行号/注入方式只有一份 —— 否则两条守卫会各自漂移，漂移的那条必然假绿
 * （`docs-tool-names` 头注里 `#100` 的同一条硬约束）。
 *
 * 这里的接口只做"文本 → 命中"（`name` / 1-based `line` / 该行原文），不含任何白名单/
 * 债务判断：判据归各守卫自己，算子保持无语义。
 */

export interface ToolNameHit {
	name: string;
	/** 1-based 行号（报错要能直接跳到那一行）。 */
	line: number;
	text: string;
}

/**
 * `onedev_` 后必须紧跟**小写字母**：于是 `onedev_*`（家族通配）与裸 `onedev_` 不算名字。
 * 这不是漏扫——`onedev_*` 是文档里对"整族工具"的合法提法，把它算成名字必然误报；
 * 但"只写通配不给具体名"会被覆盖轴抓住。
 */
const TOOL_NAME_RE = /\bonedev_[a-z][a-z0-9_]*/g;

/** 全量抽取：逐行、全文件、无位置哨兵（禁行区间 / 前 N / break）。 */
export function scanToolNames(text: string): ToolNameHit[] {
	const hits: ToolNameHit[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const lineText = lines[i];
		for (const m of lineText.matchAll(TOOL_NAME_RE)) {
			hits.push({ name: m[0], line: i + 1, text: lineText.trim() });
		}
	}
	return hits;
}

/** 在 1-based `atLine` 之前插入一行，返回新文本（模拟真实漂移，不改真实文件）。 */
export function injectLine(text: string, atLine: number, lineText: string): string {
	const lines = text.split("\n");
	lines.splice(atLine - 1, 0, lineText);
	return lines.join("\n");
}

/** 失败信息：文件:行 + 名字 + 该行原文（reviewer 可直接跳行核对）。 */
export function formatHits(
	header: string,
	hits: readonly { doc: string; line: number; name: string; text: string; reason?: string }[]
): string {
	if (hits.length === 0) return "";
	return [
		`${header}（${hits.length} 处）：`,
		...hits.map(
			(x) =>
				`  ${x.doc}:${x.line} \`${x.name}\`${x.reason === undefined ? "" : ` —— ${x.reason}`}\n    该行：${x.text}`
		),
	].join("\n");
}
