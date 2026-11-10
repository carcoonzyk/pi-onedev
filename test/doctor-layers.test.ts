/**
 * 分层映射的**语义**判据（pi-onedev#176 轮 2 评审 P2-1/P2-2/W-2）。
 *
 * 这三条都不是"文案好看"问题，而是**读报告的人会走错行动路线**的问题：
 *  1. `config.file` 只承载**文件层**病因。账号名写错（`/onedev-doctor typoo`）时文件完全
 *     正常，把它报成"配置写坏了"会让用户去重写 JSON —— 修错了东西。
 *  2. `protocol.evicted-late` 的口径必须与机制一致：计数发生在 id **已被挤出**保留窗口
 *     之后（`connection.ts` 的 `lateAfterEviction`），说成"窗口内"与实现相反。
 *  3. `account.session` / `runtime.recent-error` 读的是 daemon 会话账本，而 doctor 自己的
 *     `me` 探针**会写**这本账（lastAuth / me 缓存）。不标注取样来源就是在长跑 daemon 上
 *     自证其罪：报告里那条"最近认证=失败"可能正是本次体检造成的。
 */
import { describe, expect, it } from "vitest";
import { type AccountFacts, accountItems } from "../src/doctor/layers/account.js";
import { protocolItems } from "../src/doctor/layers/protocol.js";
import { type RuntimeFacts, runtimeItems } from "../src/doctor/layers/runtime.js";
import { type ConfigFacts, configItems } from "../src/doctor/layers/setup.js";
import type { SessionView } from "../src/doctor/status-view.js";
import type { RawItem } from "../src/doctor/types.js";

function item(items: RawItem[], id: string): RawItem {
	const found = items.find((entry) => entry.id === id);
	if (found === undefined) throw new Error(`缺 ${id}`);
	return found;
}

const FAILED_AUTH: SessionView = {
	sessionKey: "work@https://www.onedev.test",
	generation: 3,
	configPath: "/mnt/tmp/pi-onedev-w6-evidence/config.json",
	server: "https://www.onedev.test",
	login: "work",
	credentialKind: "token",
	inFlight: 0,
	retiredGenerations: 1,
	closeFailures: 0,
	me: { upstreamAttempts: 1, upstreamOk: 0, cacheHits: 0 },
	credentialResolutions: 2,
	queue: { waiting: 0, maxWaiting: 32, waitMsTotal: 0 },
	pool: {
		activeRequests: 0,
		waiting: 0,
		maxWaiting: 32,
		waitMsTotal: 0,
		upstreamRequests: 1,
		retries: 1,
		busyRejections: 0,
		connects: 1,
		closed: false,
	},
	meCachedAt: 1_000,
	lastAuth: { ok: false, at: 2_000, code: "HTTP_STATUS", phase: "response", attempts: 2 },
};

function accountFacts(probe: AccountFacts["probe"]): AccountFacts {
	return {
		identity: {
			name: "work",
			server: "https://www.onedev.test",
			login: "work",
			selection: "default",
			credentialKind: "token",
		},
		sessions: [FAILED_AUTH],
		statusError: null,
		meError: { code: "HTTP_STATUS", phase: "response", attempts: 2, status: 401, message: "401" },
		probe,
		now: 3_000,
	};
}

function runtimeFacts(probe: RuntimeFacts["probe"]): RuntimeFacts {
	return {
		sessions: [FAILED_AUTH],
		statusError: null,
		daemonConnections: 1,
		daemonActiveRequests: 0,
		probe,
	};
}

describe("account.session / runtime.recent-error 的取样来源（W-2）", () => {
	it("🔴 本次探针失败 ⇒ 会话项点名「该失败可能由本探针产生」（否则 doctor 自证其罪）", () => {
		const session = item(
			accountItems(accountFacts({ ran: true, ok: false, code: "HTTP_STATUS" })),
			"account.session"
		);
		expect(session.detail).toContain("本次 doctor 的 me 探针");
		expect(session.detail).toContain("可能由本探针产生");
		// 历史状态仍然必须在场：标注取样来源不是把账本藏起来。
		expect(session.detail).toContain("最近认证=失败");
		expect(session.detail).toContain("phase=response");
	});

	it("🔴 本次探针成功 ⇒ 仍标注取样来源，但不宣称失败由探针产生", () => {
		const session = item(accountItems(accountFacts({ ran: true, ok: true })), "account.session");
		expect(session.detail).toContain("本次 doctor 的 me 探针");
		expect(session.detail).not.toContain("可能由本探针产生");
	});

	it("负控：探针没跑（配置层失败）⇒ 不得凭空标注「本次探针」", () => {
		const session = item(accountItems(accountFacts({ ran: false, ok: false })), "account.session");
		expect(session.detail).not.toContain("本次 doctor 的 me 探针");
	});

	it("🔴 runtime.recent-error 同样标注取样来源（同一本账，两个消费者）", () => {
		const recent = item(
			runtimeItems(runtimeFacts({ ran: true, ok: false, code: "HTTP_STATUS" })),
			"runtime.recent-error"
		);
		expect(recent.detail).toContain("本次 doctor 的 me 探针");
		expect(recent.detail).toContain("可能由本探针产生");

		const noProbe = item(
			runtimeItems(runtimeFacts({ ran: false, ok: false })),
			"runtime.recent-error"
		);
		expect(noProbe.detail).not.toContain("本次 doctor 的 me 探针");
	});
});

describe("protocol.evicted-late 的口径（P2-2）", () => {
	const connected = {
		connected: true,
		protocolViolations: 0,
		lastViolation: null,
		evictedLateCount: 0,
		evictedOverflowed: false,
	};

	it("🔴 0 次也必须说清是被挤出保留窗口之后的合法晚到帧（不是「窗口内」）", () => {
		const late = item(protocolItems({ observation: connected }), "protocol.evicted-late");
		expect(late.detail).toContain("被挤出保留窗口后");
		expect(late.detail).not.toContain("淘汰窗口内的合法");
	});

	it("🔴 >0 次是 WARN 且口径与 0 次同源同一句", () => {
		const late = item(
			protocolItems({ observation: { ...connected, evictedLateCount: 3 } }),
			"protocol.evicted-late"
		);
		expect(late.status).toBe("WARN");
		expect(late.detail).toContain("被挤出保留窗口后");
		expect(late.detail).toContain("3");
		expect(late.detail).not.toContain("淘汰窗口内的合法");
	});
});

describe("config.file 只承载文件层病因（P2-1）", () => {
	const base: ConfigFacts = {
		configPath: "/mnt/tmp/pi-onedev-w6-evidence/config.json",
		exists: true,
		mode: 0o600,
		size: 128,
		loadError: null,
		accounts: ["work", "home"],
		defaultAccount: "work",
		resolved: null,
		resolveError: null,
	};

	it("🔴 文件正常、账号名写错 ⇒ config.file PASS，config.parse FAIL 且指引指向账号选择", () => {
		const items = configItems({
			...base,
			resolveError: {
				code: "CONFIG_INVALID",
				message: 'pi-onedev: unknown account "typoo". Available accounts: work, home',
			},
		});
		const file = item(items, "config.file");
		expect(file.status).toBe("PASS");
		expect(file.detail).not.toContain("unknown account");
		const parse = item(items, "config.parse");
		expect(parse.status).toBe("FAIL");
		expect(parse.detail).toContain('unknown account "typoo"');
		expect(parse.hint).toContain("accounts[name]");
		expect(parse.hint).not.toContain("JSON 形状");
	});

	it("负控：文件层失败仍然由 config.file 承载（不能因为修 P2-1 把文件病因挪走）", () => {
		const items = configItems({
			...base,
			loadError: {
				code: "CONFIG_INVALID",
				message: "cannot parse config file …: Unexpected token",
			},
		});
		const file = item(items, "config.file");
		expect(file.status).toBe("FAIL");
		expect(file.hint).toContain("JSON 形状");
		expect(item(items, "config.parse").status).toBe("FAIL");
	});
});
