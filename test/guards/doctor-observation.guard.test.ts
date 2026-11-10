/**
 * 守卫：doctor 的三件协议观测事实**结构性可达且分开呈现**（pi-onedev#176 验收项 1–3）。
 *
 * 病史（W2/W4 移交）：
 *  - `evictedLateCount`（**被挤出保留窗口后仍属合法**的晚到帧）与 `protocolViolations`（协议违规）是
 *    两件事；把它们混成"最近错误"会让 doctor 把正常晚到响应报成协议损坏；
 *  - `evictedOverflowed` 此前只以 `" (window overflow possible)"` 的形式**拼在错误文案**
 *    里 —— 唯一的读取方式是对 message 做 substring 判别，而 #176 明确禁止这条口径。
 *
 * 本守卫用**真 socket + 真帧**把连接驱动到两层窗口溢出，再问 doctor 的读取点：
 *  1. 溢出已 latch 但**还没有任何违规**时（没有可解析的文案），structured 位必须是 true
 *     —— 这是 substring 实现必然回答错的判别点（对端一条违规都没发过）；
 *  2. 溢出后收到被丢弃 id 的晚到帧 ⇒ 违规 1 次，且结构化 `overflowPossible === true`、
 *     `kind === "unknown-response-id"` ⇒ doctor 把该项报 WARN（不是 FAIL）；
 *  3. 负控：**未溢出**的连接上出现一个陌生 id ⇒ `overflowPossible === false` ⇒ 报 FAIL
 *     （"可能含合法晚到帧"的解释不能被滥用成"违规一律 WARN"）；
 *  4. **分账**：只把第一层 `voided` 撑满（第二层 `evicted` 未满）时，被挤出 id 的晚到帧是
 *     **合法晚到**而非违规 ⇒ `evictedLateCount` 必须真的被 client 转发、且该项走 WARN 分支。
 *     这一例是 `client.observation()` → `protocol.evicted-late` 这一跳的**唯一**判别点：
 *     把转发改成常量 0，前两条用例仍然全绿（它们只断言 0），这一条必须红。
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { cancelledError } from "../../src/protocol/errors.js";
import { FrameDecoder, encodeFrame } from "../../src/protocol/frame.js";
import { VOIDED_ID_LIMIT } from "../../src/uds/connection.js";
import { ACCOUNT, tempSocketPath, waitFor } from "../support/uds-fixtures.js";

const { protocolItems } = (await import("../../dist/doctor/layers/protocol.js")) as {
	protocolItems: (facts: {
		observation: ReturnType<typeof readObservation> | null;
	}) => Array<{ id: string; status: string; detail: string; hint: string }>;
};
const { readObservation } = (await import("../../dist/doctor/observation.js")) as {
	readObservation: (client: unknown) => {
		connected: boolean;
		protocolViolations: number;
		lastViolation: { kind: string; detail: string; overflowPossible: boolean } | null;
		evictedLateCount: number;
		evictedOverflowed: boolean;
	} | null;
};
const { UdsOneDevClient } = (await import("../../dist/uds/client.js")) as {
	UdsOneDevClient: new (options: { socketPath: string; account: typeof ACCOUNT }) => {
		request(method: string, path: string, opts: { signal?: AbortSignal }): Promise<unknown>;
		close(): void;
	};
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

interface Peer {
	socketPath: string;
	requestIds: string[];
	cancelAcks: number;
	sendLate: (id: string) => void;
}

async function startPeer(prefix: string): Promise<Peer> {
	const tmp = tempSocketPath(prefix);
	cleanups.push(() => tmp.cleanup());
	const peer: Peer = {
		socketPath: tmp.socketPath,
		requestIds: [],
		cancelAcks: 0,
		sendLate: () => undefined,
	};
	const server = net.createServer((socket) => {
		const decoder = new FrameDecoder();
		const send = (frame: Record<string, unknown>) => socket.write(encodeFrame(frame));
		peer.sendLate = (id: string) => send({ id, ok: true, result: { body: "late" } });
		socket.on("error", () => undefined);
		socket.on("data", (chunk: Buffer) => {
			for (const line of decoder.push(chunk)) {
				const frame = JSON.parse(line) as {
					id?: string;
					op?: string;
					payload?: { path?: string };
				};
				if (frame.op === "hello") {
					send({
						id: frame.id,
						ok: true,
						result: {
							protocolMajor: 1,
							protocolMinor: 0,
							instanceId: "obs-peer",
							serverVersion: "obs-0",
						},
					});
					continue;
				}
				if (frame.op === "cancel") {
					peer.cancelAcks += 1;
					send({ id: frame.id, ok: true, result: { cancelled: true } });
					continue;
				}
				peer.requestIds.push(frame.id ?? "");
				// 顺序屏障：同一连接上先写的晚到帧必先被客户端处理，所以"这次真 RPC 的响应
				// 到达"就是"晚到帧已被消费"的确定性信号 —— 不靠 sleep、也不靠轮询计时。
				if (frame.payload?.path === "/barrier")
					send({ id: frame.id, ok: true, result: { body: "ok" } });
			}
		});
	});
	await new Promise<void>((r) => server.listen(tmp.socketPath, r));
	cleanups.push(async () => {
		await new Promise<void>((r) => server.close(() => r()));
	});
	return peer;
}

async function openClient(peer: Peer) {
	const client = new UdsOneDevClient({ socketPath: peer.socketPath, account: ACCOUNT });
	cleanups.push(() => client.close());
	return client;
}

/**
 * 用真实取消帧跑 `cycles` 轮取消（每轮登记 2 个作废 id：原 id 与 `<id>-cancel`）。
 *
 * 边界与 `test/guards/voided-bounded.guard.test.ts` 同形：`voided` 在 2×cycles > limit
 * 时开始溢出，被挤出的 id 落到第二层 `evicted`；第二层满 `VOIDED_ID_LIMIT` 才置 latch。
 */
async function cancelCycles(
	peer: Peer,
	client: Awaited<ReturnType<typeof openClient>>,
	cycles: number
) {
	for (let i = 0; i < cycles; i += 1) {
		const ac = new AbortController();
		const inflight = client.request("GET", "/never-answered", { signal: ac.signal });
		await waitFor(() => peer.requestIds.length === i + 1);
		ac.abort();
		await inflight.catch(() => cancelledError());
		await waitFor(() => peer.cancelAcks === i + 1);
	}
}

/** 两层保留窗口都溢出（第二层也满 ⇒ latch）。 */
async function overflowWindows(peer: Peer, client: Awaited<ReturnType<typeof openClient>>) {
	await cancelCycles(peer, client, VOIDED_ID_LIMIT * 2 + 16);
}

function item(items: Array<{ id: string; status: string }>, id: string) {
	const found = items.find((entry) => entry.id === id);
	if (found === undefined) throw new Error(`缺 ${id}`);
	return found;
}

describe("guard: doctor 的三件协议观测事实（pi-onedev#176）", () => {
	it(
		"🔴 溢出 latch 在「零违规」时就已结构化可读（substring 实现必然答错）",
		{ timeout: 120_000 },
		async () => {
			const peer = await startPeer("w6-obs-overflow-");
			const client = await openClient(peer);
			await overflowWindows(peer, client);

			const observation = readObservation(client);
			expect(observation).not.toBeNull();
			if (observation === null) return;
			// 一条违规都没发生过 ⇒ 没有任何 message 可供 substring 判别。
			expect(observation.protocolViolations).toBe(0);
			expect(observation.lastViolation).toBeNull();
			expect(observation.evictedLateCount).toBe(0);
			expect(observation.evictedOverflowed, "两层窗口溢出必须留下结构化 latch").toBe(true);

			// 三项分开呈现：违规/晚到两项 PASS，溢出单独 WARN。
			const items = protocolItems({ observation });
			expect(items.map((i) => i.id)).toEqual([
				"protocol.violations",
				"protocol.evicted-late",
				"protocol.evicted-overflowed",
			]);
			expect(item(items, "protocol.violations").status).toBe("PASS");
			expect(item(items, "protocol.evicted-late").status).toBe("PASS");
			expect(item(items, "protocol.evicted-overflowed").status).toBe("WARN");
		}
	);

	it(
		"🔴 溢出后晚到帧：违规 1 次但报 WARN（结构化 overflowPossible，不解析文案）",
		{ timeout: 120_000 },
		async () => {
			const peer = await startPeer("w6-obs-late-");
			const client = await openClient(peer);
			await overflowWindows(peer, client);
			const dropped = peer.requestIds[0] as string;
			peer.sendLate(dropped);
			await waitFor(() => (readObservation(client)?.protocolViolations ?? 0) > 0);

			const observation = readObservation(client);
			if (observation === null) throw new Error("observation 不可读");
			expect(observation.protocolViolations).toBe(1);
			expect(observation.evictedLateCount).toBe(0); // 两层都丢过的 id ⇒ 回到违规（一次性）
			expect(observation.evictedOverflowed).toBe(true);
			expect(observation.lastViolation?.kind).toBe("unknown-response-id");
			expect(observation.lastViolation?.overflowPossible).toBe(true);

			const items = protocolItems({ observation });
			const violations = item(items, "protocol.violations");
			expect(violations.status).toBe("WARN");
			expect(violations.detail).toContain("淘汰窗口已溢出");
			expect(violations.hint).toContain("可能含合法晚到帧");
		}
	);

	it(
		"🔴 被挤出保留窗口（第二层未满）的 id 晚到 ⇒ evictedLateCount 真被转发 + 该项 WARN",
		{ timeout: 120_000 },
		async () => {
			const peer = await startPeer("w6-obs-evicted-");
			const client = await openClient(peer);
			// 每轮取消净登记 1 条（原 id 留在 voided；`<id>-cancel` 被它自己的 ack 消费掉），
			// 所以第一层在 257 轮开始溢出、第二层每次接 1 条。300 轮 ⇒ 第二层只有约 44 条，
			// **远未满**（< 256）⇒ 这正是 "被挤出但未溢出" 的那条路径。
			// （边界换算与 test/guards/voided-bounded.guard.test.ts:290-293 同源。）
			const cycles = VOIDED_ID_LIMIT + 44;
			await cancelCycles(peer, client, cycles);
			const before = readObservation(client);
			if (before === null) throw new Error("observation 不可读");
			expect(before.evictedOverflowed, "本用例的前提：第二层窗口未溢出").toBe(false);
			expect(before.evictedLateCount).toBe(0);
			expect(before.protocolViolations).toBe(0);

			// 对**已被挤出且仍在第二层窗口里**的那个 id 补一帧（真实 daemon 在取消风暴后就是
			// 这么晚到的）：取最后一条进 evicted 的 id，位置换算与上引同形。
			peer.sendLate(peer.requestIds[cycles - VOIDED_ID_LIMIT - 1] as string);
			await client.request("GET", "/barrier");

			const observation = readObservation(client);
			if (observation === null) throw new Error("observation 不可读");
			// 🔴 判别点 A：client 必须把连接级计数转发出来（改成常量 0 ⇒ 这里红）。
			expect(observation.evictedLateCount).toBe(1);
			// 晚到帧与违规分账：它不该被记成协议违规。
			expect(observation.protocolViolations).toBe(0);
			expect(observation.evictedOverflowed).toBe(false);

			const items = protocolItems({ observation });
			const late = item(items, "protocol.evicted-late");
			// 🔴 判别点 B：>0 必须走 WARN 分支，detail 用的是**真实计数**。
			expect(late.status).toBe("WARN");
			expect(late.detail).toContain("1 次");
			expect(item(items, "protocol.violations").status).toBe("PASS");
		}
	);

	it("负控：未溢出的连接上出现陌生 id ⇒ overflowPossible=false 且该项 FAIL", async () => {
		const peer = await startPeer("w6-obs-clean-");
		const client = await openClient(peer);
		// 先建立连接（hello 已应答）并留一条在途请求，再补一帧完全陌生的 id。
		void client.request("GET", "/never-answered", { signal: undefined }).catch(() => undefined);
		await waitFor(() => peer.requestIds.length === 1);
		peer.sendLate("stranger-id");
		await waitFor(() => (readObservation(client)?.protocolViolations ?? 0) > 0);

		const observation = readObservation(client);
		if (observation === null) throw new Error("observation 不可读");
		expect(observation.evictedOverflowed).toBe(false);
		expect(observation.lastViolation?.overflowPossible).toBe(false);
		expect(observation.lastViolation?.kind).toBe("unknown-response-id");
		const items = protocolItems({ observation });
		expect(item(items, "protocol.violations").status).toBe("FAIL");
		expect(item(items, "protocol.evicted-overflowed").status).toBe("PASS");
	});

	it("只读快照：连续读两次逐字段相同（doctor 检查不影响被观测对象）", async () => {
		const peer = await startPeer("w6-obs-idempotent-");
		const client = await openClient(peer);
		void client.request("GET", "/never-answered", { signal: undefined }).catch(() => undefined);
		await waitFor(() => peer.requestIds.length === 1);
		const first = readObservation(client);
		const second = readObservation(client);
		expect(second).toEqual(first);
	});

	it("客户端没有 observation() ⇒ readObservation 返回 null（调用方必须响亮失败）", () => {
		expect(readObservation({})).toBeNull();
		expect(readObservation(null)).toBeNull();
		expect(readObservation({ observation: () => ({ protocolViolations: Number.NaN }) })).toBeNull();
	});
});
