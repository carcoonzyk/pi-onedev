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
