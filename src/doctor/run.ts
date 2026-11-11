/**
 * /onedev-doctor 的编排（pi-onedev#176）：采集一次 → 纯映射成项 → 成形一份报告。
 *
 * **一份报告对象**是唯一产物：文本与 JSON 都是它的渲染（`render-text.ts` / `render-json.ts`）。
 * 这里不排版、不打印、不发消息给模型——命令层决定交付：文本进 `ctx.ui.notify`，
 * `--json` 的完整字节流走 `json-exit.ts`（stdout / 文件，pi-onedev#182）。
 */
import { type Timeouts, gather } from "./gather.js";
import { accountItems } from "./layers/account.js";
import { daemonItems } from "./layers/daemon.js";
import { protocolItems } from "./layers/protocol.js";
import { runtimeItems } from "./layers/runtime.js";
import { configItems, surfaceItems } from "./layers/setup.js";
import { upstreamItems } from "./layers/upstream.js";
import { buildReport } from "./report.js";
import type { DoctorReport, RawItem } from "./types.js";

export interface RunDoctorOptions {
	/** 显式账号（省略 = 默认账号；与工具面同一优先级）。 */
	account?: string | undefined;
	/** 宿主注册的工具名（null = 宿主不提供；doctor 会如实说"无法自证"）。 */
	toolNames?: readonly string[] | null;
	timeouts?: Partial<Timeouts>;
	now?: () => number;
}

export async function runDoctor(opts: RunDoctorOptions = {}): Promise<DoctorReport> {
	const now = opts.now ?? Date.now;
	const facts = await gather({
		account: opts.account,
		toolNames: opts.toolNames ?? null,
		timeouts: opts.timeouts ?? {},
		now,
	});
	const items: RawItem[] = [
		...surfaceItems(facts.surface),
		...configItems(facts.config),
		...daemonItems(facts.daemon),
		...accountItems(facts.account),
		...runtimeItems(facts.runtime),
		...protocolItems(facts.protocol),
		...upstreamItems(facts.upstream),
	];
	return buildReport(
		{
			generatedAt: facts.generatedAt,
			account: facts.accountName,
			server: facts.server,
			configPath: facts.configPath,
			daemonStartedByDoctor: facts.startedByDoctor,
			items,
			notes: facts.notes,
		},
		facts.secrets
	);
}
