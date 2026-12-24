/**
 * 守卫：附件下载**接线**（pi-onedev#192）。
 *
 * 为什么这条守卫必须存在（WCN 的教训）：#192 的判据不是「有没有一个下载函数」，而是
 * 「**同一份判据**在 daemon 与客户端两侧真的被调用」。这类接线最容易的退化形态是：
 * 判据在一处写得很漂亮，另一处自己抄了个正则（或干脆没调），业务测试照样全绿 ——
 * 因为业务测试只走一条路。
 *
 * 三条判据：
 *  1. **单一事实源**：路径白名单只定义一次；任何提到它的文件都必须在下面的 census 里登记
 *     （双向对账：登记了却不接线 ⇒ 红；接线了却没登记 ⇒ 红）；
 *  2. **两侧都接线**：daemon 入站校验 + 客户端发帧前，各自有真实调用点；
 *  3. **不复制实现**：daemon handler 只能委托 Direct 客户端，不许自带第二份落盘逻辑。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../../src");

function read(rel: string): string {
	return readFileSync(path.join(SRC, rel), "utf8");
}

const GUARD_TOKEN = /assertSafeDownloadPath|parseDownloadPath/g;

/** 事实源（唯一定义处）。 */
const DEFINITION = "runtime/download-path.ts";

/** census：每个消费者 + 它在生产里真的调用的那个锚点。 */
const CONSUMERS: { file: string; anchor: RegExp; role: string }[] = [
	{
		file: "protocol/validate.ts",
		anchor: /parseDownloadPath\(/,
		role: "daemon 入站白名单（request/download 帧校验）",
	},
	{
		file: "uds/client.ts",
		anchor: /assertSafeDownloadPath\(/,
		role: "UDS 客户端：发帧前拒绝非法站点路径",
	},
	{
		file: "client.ts",
		anchor: /assertSafeDownloadPath\(/,
		role: "Direct 客户端：抓取前拒绝非法站点路径",
	},
	{
		file: "attachments/url.ts",
		anchor: /parseDownloadPath\(/,
		role: "业务层 URL 解析（相对/同源绝对 → 站点路径）",
	},
	{
		file: "runtime/site-download.ts",
		anchor: /downloadUrlFor\(/,
		role: "落盘实现：出站 URL 的唯一成形点（不信任调用方）",
	},
	{
		file: "attachments/list.ts",
		anchor: /parseDownloadPath\(/,
		role: "清单扫描：合法引用 vs invalidRefs 的分类",
	},
];

/** 生产事实域 = src 下所有 .ts（git 跟踪表；新增目录自动纳入，不硬编码单路径）。 */
function srcFiles(): string[] {
	// --others：新增但尚未 commit 的文件同样属于**生产事实域**（否则守卫在提交前是瞎的）。
	return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src"], {
		cwd: path.resolve(SRC, ".."),
	})
		.toString()
		.split("\n")
		.filter((f) => f.length > 0 && f.endsWith(".ts"));
}

function relOf(repoRel: string): string {
	return repoRel.replace(/^src\//, "");
}

describe("#192 守卫：附件下载接线（单一事实源 + 双侧调用 + 不复制实现）", () => {
	it("路径白名单只定义一次（唯一定义点在 runtime/download-path.ts）", () => {
		const definers = srcFiles().filter((f) =>
			/export function parseDownloadPath\(/.test(read(relOf(f)))
		);
		expect(definers).toEqual([`src/${DEFINITION}`]);
	});

	it("census 双向对账：登记的每个消费者都在真调用，提到它的文件都必须登记", () => {
		const registered = new Set([DEFINITION, ...CONSUMERS.map((c) => c.file)]);
		const mentioners = new Set<string>();
		for (const f of srcFiles()) {
			const rel = relOf(f);
			const text = read(rel);
			if (!new RegExp(GUARD_TOKEN.source).test(text)) continue;
			mentioners.add(rel);
		}
		// 反向：接线了却没登记 ⇒ 红（新增消费者必须进 census，否则本守卫无法对它负责）
		expect([...mentioners].sort()).toEqual([...registered].sort());
		// 正向：登记的每个人都必须真的**调用**（只 import 不用 = 没接线）
		for (const c of CONSUMERS) {
			expect(c.anchor.test(read(c.file)), `${c.file} (${c.role})`).toBe(true);
		}
	});

	it("daemon handler 只委托 Direct 客户端，不自带第二份落盘实现", () => {
		const handlers = read("sessions/handlers.ts");
		expect(handlers).toMatch(/client\.downloadSitePath\(sitePath, \{ signal \}\)/);
		expect(handlers).not.toMatch(/downloadSiteFile\(/);
		expect(handlers).not.toMatch(/createHash\(/);
	});

	it("上限与 TTL 单一事实源，且两处调用点都在（启动 + 每次下载前）", () => {
		const all = srcFiles().map((f) => read(relOf(f)));
		const limitDefs = all.filter((t) => /export const MAX_DOWNLOAD_BYTES\s*=/.test(t));
		expect(limitDefs).toHaveLength(1);
		const ttlDefs = all.filter((t) => /export const DOWNLOAD_TTL_MS\s*=/.test(t));
		expect(ttlDefs).toHaveLength(1);
		expect(read("daemon/runtime.ts")).toMatch(/sweepDownloadRoot\(/);
		expect(read("runtime/site-download.ts")).toMatch(/sweepDownloadRoot\(/);
	});

	it("协议面：download op 在 OPS 与载荷白名单里，能力名只有一处声明", () => {
		const messages = read("protocol/messages.ts");
		expect(messages).toMatch(/\| "download"/);
		expect(messages).toMatch(/"download\.attachment"/);
		const validate = read("protocol/validate.ts");
		expect(validate).toMatch(/download: \["account", "path"\]/);
		// 能力名只有一处声明（messages.ts），客户端读常量而不是再写一遍字面量。
		const declared = srcFiles().filter((f) => /"download\.attachment"/.test(read(relOf(f))));
		expect(declared).toEqual(["src/protocol/messages.ts"]);
		expect(read("uds/client.ts")).toMatch(/DOWNLOAD_CAPABILITY/);
	});

	it("取消链同样接线：downloadSitePath 在调用作用域里被拦住（否则取消是黑洞）", () => {
		expect(read("runtime/call-scope.ts")).toMatch(/case "downloadSitePath":/);
	});
});
