/**
 * 守卫：`pi-onedev` → `pi-app-drawer` 的**唯一接缝**（pi-onedev#200 / pi-app-drawer#20 决策 2、3B）。
 *
 * 判据全在**运行时行为**上（真调 `src/index.ts` 的默认导出、真收 `registerTool`/`on`），
 * 没有一处是对源码的 grep / `toContain`：
 *
 *  - **双相幂等上架**：`register(api)` 时若 `globalThis[Symbol.for("pi-app-drawer.v1")]` 已在场
 *    ⇒ 立即入队；`session_start` 再补一次。幂等的键是**桥对象**（同一座桥只入队一次），
 *    而不是进程——抽屉重载换了新桥状态时应当对新桥重新上架。
 *  - **清单内容**：`id` / `group`（ADR #11 的 `研发协作`）/ `guardPolicy: "block_once"` /
 *    `tools`（= `EXPECTED_ONEDEV_TOOLS`，**不硬编码 4 或 5**）/ `skills` 指向磁盘上的
 *    `skills/pi-onedev/SKILL.md` / `mustReadRules` **就是** `protocol.ts` 的
 *    `ONEDEV_PROTOCOL_SECTION`（规矩面只搬家，不复制——复制就是第二真相源）。
 *  - **缺席即报错**：桥缺席或未认领 ⇒ `ctx.ui.notify(..., "error")`；且**绝不**退回
 *    `before_agent_start`（handler 表里根本不该出现这个名字，否则"静默注入系统提示词"
 *    这条被决策 2 否决的退路又回来了）。
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import register from "../../src/index.js";
import { ONEDEV_PROTOCOL_SECTION } from "../../src/protocol.js";
import { EXPECTED_ONEDEV_TOOLS } from "../../src/tool-surface.js";

/** 桥接符号键：与 `pi-app-drawer` 的 `types.ts` 同源（`Symbol.for` 让双方共享同一实例）。 */
const BRIDGE_SYMBOL = Symbol.for("pi-app-drawer.v1");
const BRIDGE_ALIAS = "__piAppDrawer";

/** 插件写入抽屉的原始清单（本仓只写 `AppManifestInput`，归一由抽屉侧负责）。 */
interface ManifestInput {
	id?: string;
	title?: string;
	group?: string;
	summary?: string;
	tools?: string[];
	keywords?: string[];
	/** 叶级声明面（pi-app-drawer#84 归一 + 校验；pi-onedev#215 落地）：键 ⊆ tools。 */
	leafKeywords?: Record<string, string[]>;
	skills?: Array<{ name?: string; path?: string; summary?: string }>;
	mustReadRules?: string | string[];
	guardPolicy?: string;
}

interface RegisterOutcome {
	status: "queued" | "delivered";
	deliveries: number;
}

/** `pi-app-drawer` 的进程级桥：本测试只忠实到"插件真会用到的那几个成员"。 */
interface FakeBridge {
	version: 1;
	registrations: ManifestInput[];
	sinks: unknown[];
	diagnostics: unknown[];
	isClaimed(): boolean;
	registerApp(input: ManifestInput, context?: unknown): RegisterOutcome;
	claimApps(sink: unknown): { manifests: ManifestInput[]; alreadyClaimed: boolean };
	/** 记账：插件实际递交给桥的清单（逐条留档，便于断言"只递了一次"）。 */
	calls: ManifestInput[];
	/** 注入故障：让 `registerApp` 抛错（模拟抽屉侧拒收非法清单）。 */
	failWith?: Error;
}

type DrawerHost = Record<symbol, unknown> & { __piAppDrawer?: unknown };

function makeBridge(options: { claimed?: boolean; failWith?: Error } = {}): FakeBridge {
	const calls: ManifestInput[] = [];
	const registrations: ManifestInput[] = [];
	const claimed = options.claimed === true;
	return {
		version: 1,
		registrations,
		sinks: [],
		diagnostics: [],
		calls,
		...(options.failWith ? { failWith: options.failWith } : {}),
		isClaimed: () => claimed,
		registerApp(input) {
			if (options.failWith) throw options.failWith;
			calls.push(input);
			registrations.push(input);
			return { status: claimed ? "delivered" : "queued", deliveries: claimed ? 1 : 0 };
		},
		claimApps() {
			return { manifests: [...registrations], alreadyClaimed: claimed };
		},
	};
}

const host = globalThis as unknown as DrawerHost;
const installed: FakeBridge[] = [];

function installBridge(bridge: FakeBridge): FakeBridge {
	host[BRIDGE_SYMBOL] = bridge;
	host[BRIDGE_ALIAS] = bridge;
	installed.push(bridge);
	return bridge;
}

afterEach(() => {
	delete host[BRIDGE_SYMBOL];
	delete host[BRIDGE_ALIAS];
	installed.length = 0;
});

type Handler = (event: unknown, ctx: unknown) => unknown;

/** 假 api：只建模本扩展真用到的成员（`on` / `registerTool` / `registerCommand`）。 */
function makeApi(): { api: Record<string, unknown>; handlers: Map<string, Handler> } {
	const handlers = new Map<string, Handler>();
	const api = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerTool: () => undefined,
		registerCommand: () => undefined,
	};
	return { api, handlers };
}

function makeCtx(): { ctx: Record<string, unknown>; notify: ReturnType<typeof vi.fn> } {
	const notify = vi.fn();
	return { ctx: { ui: { notify } }, notify };
}

async function fire(
	handlers: Map<string, Handler>,
	event: string,
	ctx: ReturnType<typeof makeCtx>["ctx"]
): Promise<void> {
	const handler = handlers.get(event);
	expect(handler, `未注册 ${event} 处理器：抽屉接缝的终检相位缺失`).toBeDefined();
	await handler?.({ type: event }, ctx);
}

/** 只递一次的那条清单（多于 1 条 = 幂等破了；0 条 = 根本没上架）。 */
function singleCall(bridge: FakeBridge): ManifestInput {
	expect(bridge.calls.length, "上架次数").toBe(1);
	const call = bridge.calls[0];
	if (call === undefined) throw new Error("bridge.calls[0] 缺失");
	return call;
}

describe("guard: pi-onedev → pi-app-drawer 接缝（双相幂等上架）", () => {
	it("register 相位：桥已在场 ⇒ 立即上架，不必等 session_start", () => {
		const bridge = installBridge(makeBridge());
		const { api } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		expect(bridge.calls.length).toBe(1);
	});

	it("register 相位不打扰宿主（没有 ctx，也不许抛错打断加载）", () => {
		installBridge(makeBridge());
		const { api } = makeApi();
		expect(() =>
			register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI)
		).not.toThrow();
	});

	it("清单：id/group/guardPolicy/tools 逐字段（tools 取真相源，不硬编码 4 或 5）", () => {
		const bridge = installBridge(makeBridge());
		const { api } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const manifest = singleCall(bridge);
		expect(manifest.id).toBe("onedev");
		expect(manifest.group).toBe("研发协作");
		expect(manifest.guardPolicy).toBe("block_once");
		expect(manifest.tools).toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(manifest.title).toBeTruthy();
		expect(manifest.summary).toBeTruthy();
	});

	it("mustReadRules 就是 protocol.ts 的铁律原文（搬家，不是复制）", () => {
		const bridge = installBridge(makeBridge());
		const { api } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const manifest = singleCall(bridge);
		const rules = [manifest.mustReadRules ?? []].flat();
		expect(rules).toEqual([ONEDEV_PROTOCOL_SECTION]);
		expect(rules[0]).toContain("工单即施工事实唯一锚点");
		// #217：投递载荷就是定稿铁律（3 条 + 指针 + @scope），旧整包不得回流。
		expect(rules[0]).toContain("@scope:app");
		expect(rules[0]).toContain("正文见全文与 SKILL「规矩在哪」");
		expect(rules[0]).not.toContain("宪法");
	});

	it("skills 指向磁盘上的 skills/pi-onedev/SKILL.md（绝对路径 + 文件真实存在）", () => {
		const bridge = installBridge(makeBridge());
		const { api } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const manifest = singleCall(bridge);
		const skills = manifest.skills ?? [];
		expect(skills.length, "AppManifest.skills 必须恰好一条（pi-onedev 说明书）").toBe(1);
		const skill = skills[0];
		if (skill === undefined) throw new Error("skills[0] 缺失");
		expect(skill.name).toBe("pi-onedev");
		expect(typeof skill.path).toBe("string");
		const skillPath = String(skill.path);
		expect(path.isAbsolute(skillPath), `skills[0].path 必须是磁盘绝对路径：${skillPath}`).toBe(
			true
		);
		expect(skillPath.endsWith(path.join("skills", "pi-onedev", "SKILL.md"))).toBe(true);
		expect(existsSync(skillPath), `skills[0].path 指向的文件不存在：${skillPath}`).toBe(true);
	});
});

describe("guard: pi-onedev → pi-app-drawer 接缝（session_start 终检）", () => {
	it("register 相位缺席、session_start 补上：同一座桥只入队一次", async () => {
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const bridge = installBridge(makeBridge({ claimed: true }));
		const { ctx, notify } = makeCtx();
		await fire(handlers, "session_start", ctx);
		expect(bridge.calls.length).toBe(1);
		expect(notify).not.toHaveBeenCalled();
		// 幂等：第二次会话开始不得重复入队（队列里出现同 id 的两条 = 抽屉侧要仲裁重复）。
		await fire(handlers, "session_start", ctx);
		expect(bridge.calls.length).toBe(1);
	});

	it("桥对象被换成新的（抽屉重载）：对新桥上架一次，不因旧桥见过而跳过", async () => {
		const first = installBridge(makeBridge({ claimed: true }));
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		expect(first.calls.length).toBe(1);
		const second = makeBridge({ claimed: true });
		host[BRIDGE_SYMBOL] = second;
		host[BRIDGE_ALIAS] = second;
		const { ctx } = makeCtx();
		await fire(handlers, "session_start", ctx);
		expect(second.calls.length, "新桥必须收到本扩展的清单").toBe(1);
	});

	it('🔴 未认领 ⇒ notify(..., "error") 显式报错（不退回系统提示词，也不锁死单工具调用）', async () => {
		installBridge(makeBridge({ claimed: false }));
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const { ctx, notify } = makeCtx();
		await fire(handlers, "session_start", ctx);
		expect(notify).toHaveBeenCalledTimes(1);
		const [message, level] = notify.mock.calls[0] ?? [];
		expect(level, `通知级别必须是 error（实际 ${String(level)}）`).toBe("error");
		expect(String(message)).toContain("pi-onedev");
		expect(String(message)).toMatch(/抽屉|pi-app-drawer/);
	});

	it('🔴 桥缺席 ⇒ 同样 notify(..., "error")（拒绝静默降级）', async () => {
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const { ctx, notify } = makeCtx();
		await fire(handlers, "session_start", ctx);
		expect(notify).toHaveBeenCalledTimes(1);
		const [, level] = notify.mock.calls[0] ?? [];
		expect(level).toBe("error");
	});

	it('🔴 抽屉拒收（registerApp 抛错）⇒ notify(..., "error") 点名原因，不静默吞掉', async () => {
		installBridge(makeBridge({ claimed: true, failWith: new Error("AppManifest 不合法：id") }));
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const { ctx, notify } = makeCtx();
		await fire(handlers, "session_start", ctx);
		expect(notify).toHaveBeenCalledTimes(1);
		const [message, level] = notify.mock.calls[0] ?? [];
		expect(level).toBe("error");
		expect(String(message)).toContain("AppManifest 不合法");
	});

	it("🔴 绝不注册 before_agent_start（宪法不得回流系统提示词）", () => {
		installBridge(makeBridge());
		const { api, handlers } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		expect([...handlers.keys()]).not.toContain("before_agent_start");
	});
});

/**
 * 声明面守卫（票 pi-onedev#215 = **逐字照抄** `#205` resolution 评论 13563；
 * 叶词表按 `#220` 词面定稿评论 13854 更新，`summary` / `keywords` 两段保持 `#205` 原文不动）。
 *
 * 判据形态与其它守卫不同：这里比的是**文案的逐字相等**，因为票面唯一事实源就是那段 resolution
 * 文本（`summary` 两句 / `keywords` 六词 / `alts` 键缺席 / 8 叶 `leafKeywords` 表）。
 * 于是本文件里那份规格表**必须**是 src 的第二份拷贝——`toEqual` 就是那条判据；把两份合并成
 * 一份（测试从 src 读期望值）会让这条守卫永远绿，正是 `#111` 治过的「基线被悄悄改掉」。
 *
 * 四个语义边界（都是票面点名的，不是本文件自创）：
 *  ① `summary` 两句定稿：首句含动作词「治理」（R1 靶）、汉字数够（R2）、无黑名单词（R4）——
 *     实测读数在真机探针里（`scentOf` 归抽屉，本仓不复制词表）。
 *  ② `keywords` 六词定稿：`claim` 已删（它是 action 枚举名，不是用户叫法），改用 `工程留痕`。
 *  ③ `alts` **键缺席**（不是空数组）：空数组会被抽屉当成「声明了替代关系表」去解析，而
 *     「没有真实替代对象」与「空表」在语义上是两件事（resolution §3 的触发条件）。
 *  ④ 8 叶词表**双向对账**：键集 == `EXPECTED_ONEDEV_TOOLS`（既不许缺口也不许幽灵叶），
 *     抽屉侧校验口径也是这条（`leafKeywords` 键 ⊆ `tools`，越界即整条清单被拒）。
 */
const RESOLUTION_SUMMARY =
	"治理 OneDev 工单、评论与平台资源。工单生命周期、子母工单拓扑、Wayfinder 前沿探针、运维与工时。";
const RESOLUTION_KEYWORDS = ["onedev", "工单", "子母工单", "wayfinder", "施工闭环", "工程留痕"];
/**
 * 8 叶词表（pi-onedev**#220** 词面定稿评论 13854 的表格逐字；键 = 工具真名，因为它必须与
 * `manifest.tools` 同域）。`#215` 的原表是 `#205` resolution §4；`#220` 在它之上**逐叶补了
 * 纯 ASCII 英文写法**（R3 双语判据：此前 8 叶里只有 `PR` / `link spec` 两处含 ASCII）。
 */
const RESOLUTION_LEAF_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
	onedev_issue: ["工单", "子母工单", "拆单", "关单", "认领", "指派", "关系边", "issue", "ticket"],
	onedev_comment: ["评论", "留痕", "更正评论", "删评论", "评论窗口", "comment"],
	onedev_frontier: ["前沿", "就绪票", "待认领", "阻塞链", "frontier"],
	onedev_pull: ["PR", "合入单", "代码评审单", "pull request"],
	onedev_build: [
		"构建",
		"流水线",
		"构建日志",
		"触发构建",
		"质量报告",
		"测试报告",
		"build",
		"pipeline",
		"job",
		"buildspec",
		"trigger",
		"problems",
		"tests",
	],
	onedev_plan: ["迭代", "排期", "项目", "工时", "审计流水", "iteration", "worklog"],
	onedev_meta: ["字段池", "查询语法", "自检", "link spec", "schema"],
	onedev_attach: ["附件", "上传", "下载链接", "attachment", "upload"],
	onedev_migrate: ["迁移", "搬工单", "复制工单", "迁移计划", "migrate"],
	onedev_settings: [
		"分支保护",
		"保护分支",
		"分支设置",
		"必跑构建",
		"settings",
		"branch protection",
	],
};

describe("guard: 声明面（pi-onedev#215 逐字照抄 #205 resolution 13563）", () => {
	const manifestOf = (): ManifestInput => {
		const bridge = installBridge(makeBridge());
		const { api } = makeApi();
		register(api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		return singleCall(bridge);
	};

	it("`summary` 逐字等于 resolution §1 定稿（两句，不是自创文案）", () => {
		expect(manifestOf().summary).toBe(RESOLUTION_SUMMARY);
	});

	it("`keywords` 逐字等于 resolution §2 六词（顺序即定稿，`claim` 已删）", () => {
		const keywords = manifestOf().keywords ?? [];
		expect(keywords).toEqual(RESOLUTION_KEYWORDS);
		expect(keywords).not.toContain("claim");
		// ⊇自己：抽屉词面闭合（App 必须能被自己的 id 叫到）的前提在本仓自面成立。
		expect(keywords).toContain("onedev");
	});

	it("🔴 `alts` 键**缺席**（不是空数组：空表 = 声明了替代关系面）", () => {
		const manifest = manifestOf();
		expect(Object.hasOwn(manifest, "alts")).toBe(false);
		expect(Object.keys(manifest)).not.toContain("alts");
	});

	it("`leafKeywords` 键集 == `EXPECTED_ONEDEV_TOOLS`（缺口与幽灵叶两个方向都判红）", () => {
		const manifest = manifestOf();
		const declared = Object.keys(manifest.leafKeywords ?? {});
		const tools = manifest.tools ?? [];
		// 双向对账：声明面齐 + 不越界（抽屉校验口径 = 键 ⊆ tools，越界整条清单被拒）。
		expect([...declared].sort()).toEqual([...EXPECTED_ONEDEV_TOOLS].sort());
		expect(tools.filter((tool) => !declared.includes(tool))).toEqual([]);
		expect(declared.filter((tool) => !tools.includes(tool))).toEqual([]);
	});

	it("8 叶词表逐字等于 resolution §4（全域扫描，不抽样、不前缀哨兵）", () => {
		const manifest = manifestOf();
		const declared = manifest.leafKeywords ?? {};
		// 规格表的键集必须与叶全集同域：规格表自己被删掉一行也要在本行红，而不是静默跳过。
		expect([...Object.keys(RESOLUTION_LEAF_KEYWORDS)].sort()).toEqual(
			[...EXPECTED_ONEDEV_TOOLS].sort()
		);
		for (const tool of EXPECTED_ONEDEV_TOOLS) {
			expect(declared[tool], `叶 ${tool} 的词表`).toEqual([
				...(RESOLUTION_LEAF_KEYWORDS[tool] ?? []),
			]);
		}
	});

	it("每叶词表非空、无空白词（抽屉归一/校验的合法输入前提）", () => {
		const declared = manifestOf().leafKeywords ?? {};
		for (const tool of EXPECTED_ONEDEV_TOOLS) {
			const words = declared[tool] ?? [];
			expect(words.length, `叶 ${tool} 词表为空`).toBeGreaterThan(0);
			expect(
				words.filter((word) => word.trim().length === 0),
				`叶 ${tool} 含空白词`
			).toEqual([]);
		}
	});
});
