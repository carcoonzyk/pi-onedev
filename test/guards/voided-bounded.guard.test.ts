/**
 * 守卫：客户端「已作废 id」集合有界且响应即删（pi-onedev#172 轮 2 / P2-3）。
 *
 * 病史：`voided` 每次取消往里加两条（原 id、`<id>-cancel`）且**永不清除**。W4/W5 的账号
 * 会话连接是进程级长命连接，取消次数单调累加 ⇒ 无界增长（每条两个短串，量小但无上界）。
 *
 * 语义要求（两件不同的事，不能只做一件）：
 *  1. **响应即删**：作废 id 是"一次性"的（原 id 的晚到响应、cancelId 的 ack 各只会来一次），
 *     收到就释放；因此**第二个**同 id 的晚到帧必须被记成协议违规（不再属于保留窗口）。
 *  2. **有界淘汰**：对端永不回原 id 时（真正的长命连接形态），保留窗口不得超过上限。
 *
 * 🔴 变异自证：把 `this.voided.delete(response.id)` 改回 `has`（不删）⇒ 第 1 个用例红在
 * `protocolViolations === 0`；把有界淘汰删掉 ⇒ 第 2 个用例红在 300 > 上限。
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { cancelledError } from "../../src/protocol/errors.js";
import { FrameDecoder, encodeFrame } from "../../src/protocol/frame.js";
import { ProtocolConnection, VOIDED_ID_LIMIT } from "../../src/uds/connection.js";
import { ACCOUNT, tempSocketPath, waitFor } from "../support/uds-fixtures.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

type Frame = Record<string, unknown>;

/** 极简对端：握手；request 帧只记账（永不回）；cancel 帧回 ack；支持手工补发晚到响应。 */
interface Peer {
	socketPath: string;
	requestIds: string[];
	cancelAcks: number;
	/** 补发某 id 的晚到响应（模拟"取消后上游才回来"）。 */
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
		const send = (frame: Frame) => socket.write(encodeFrame(frame));
		peer.sendLate = (id: string) => send({ id, ok: true, result: { body: "late" } });
		socket.on("error", () => undefined);
		socket.on("data", (chunk: Buffer) => {
			for (const line of decoder.push(chunk)) {
				const frame = JSON.parse(line) as Frame;
				if (frame.op === "hello") {
					send({
						id: frame.id,
						ok: true,
						result: {
							protocolMajor: 1,
							protocolMinor: 0,
							instanceId: "peer",
							serverVersion: "peer-0",
						},
					});
					continue;
				}
				if (frame.op === "cancel") {
					peer.cancelAcks += 1;
					send({ id: frame.id, ok: true, result: { cancelled: true } });
					continue;
				}
				peer.requestIds.push(String(frame.id));
			}
		});
	});
	await new Promise<void>((r) => server.listen(tmp.socketPath, r));
	cleanups.push(async () => {
		await new Promise<void>((r) => server.close(() => r()));
	});
	return peer;
}

async function openConn(
	peer: Peer,
	onViolation: (reason: string) => void
): Promise<ProtocolConnection> {
	const conn = await ProtocolConnection.open({ socketPath: peer.socketPath, onViolation });
	cleanups.push(() => conn.close());
	return conn;
}

function requestPayload(): Record<string, unknown> {
	return { account: ACCOUNT, method: "GET", path: "/never-answered" };
}

describe("guard: 已作废 id 的保留窗口（pi-onedev#172 / P2-3）", () => {
	it("晚到响应仍被静默丢弃，且收到即释放（第二个同 id 帧才计违规）", async () => {
		const peer = await startPeer("pi-onedev-w2-vd-late-");
		const violations: string[] = [];
		const conn = await openConn(peer, (reason) => violations.push(reason));

		const ac = new AbortController();
		const inflight = conn.call("request", requestPayload(), { signal: ac.signal });
		await waitFor(() => peer.requestIds.length === 1);
		ac.abort();
		await expect(inflight).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof Error && (err as { cause?: { code?: string } }).cause?.code === "CANCELLED"
		);
		await waitFor(() => peer.cancelAcks === 1);
		// cancelId 的 ack 已经到达 ⇒ 它被释放；原 id 仍在保留窗口里等它的晚到响应。
		expect(conn.voidedCount).toBe(1);

		const original = peer.requestIds[0] as string;
		peer.sendLate(original);
		await waitFor(() => conn.voidedCount === 0);
		// 第一个晚到响应是合法取消的遗留 ⇒ 静默丢弃，不算协议违规。
		expect(violations).toEqual([]);

		// 同一个 id 再来一次：它已经出了保留窗口 ⇒ 必须计一次违规（证明上面是"删掉了"而不是"从没存过"）。
		peer.sendLate(original);
		await waitFor(() => violations.length === 1);
		expect(violations).toHaveLength(1);
	});

	it("对端永不回原 id 时保留窗口有界（300 次取消后不超过上限）", async () => {
		const peer = await startPeer("pi-onedev-w2-vd-bound-");
		const conn = await openConn(peer, () => undefined);
		const cycles = 300;
		for (let i = 0; i < cycles; i += 1) {
			const ac = new AbortController();
			const inflight = conn.call("request", requestPayload(), { signal: ac.signal });
			await waitFor(() => peer.requestIds.length === i + 1);
			ac.abort();
			await inflight.catch(() => cancelledError());
			await waitFor(() => peer.cancelAcks === i + 1);
		}
		// 原 id 一条都没回来 ⇒ 若没有淘汰，这里会是 300（有界淘汰后恒 <= 上限）。
		expect(conn.voidedCount).toBeLessThanOrEqual(VOIDED_ID_LIMIT);
		expect(VOIDED_ID_LIMIT).toBeLessThan(cycles);
	});

	// 显式超时：300 次真实取消是**负载**（每次 2 次 RTT），不是语义边界；vitest 默认 5s 在
	// 并行门禁负载下会让它假红（与 `gate-legs` 同源纪律，见 pi-onedev#172 轮 3）。
	it(
		"淘汰窗口外晚到的合法帧：不计协议违规，另记 evictedLate（轮 3 / P2-2）",
		{ timeout: 60_000 },
		async () => {
			const peer = await startPeer("pi-onedev-w2-vd-evict-");
			const violations: string[] = [];
			const conn = await openConn(peer, (reason) => violations.push(reason));
			// 刚好越过淘汰线：每次取消登记 2 个作废 id（原 id + cancelId），但 **cancelId 的 ack 一到
			// 就被消费掉**，真正累积在窗口里的只有原 id ⇒ 必须 > 上限次取消才开始淘汰最老的。
			const cycles = VOIDED_ID_LIMIT + 16;
			for (let i = 0; i < cycles; i += 1) {
				const ac = new AbortController();
				const inflight = conn.call("request", requestPayload(), { signal: ac.signal });
				await waitFor(() => peer.requestIds.length === i + 1);
				ac.abort();
				await inflight.catch(() => cancelledError());
				await waitFor(() => peer.cancelAcks === i + 1);
			}
			expect(conn.voidedCount).toBeLessThanOrEqual(VOIDED_ID_LIMIT);

			// 第 1 个请求的 id 早已被 FIFO 淘汰（300 次取消 = 600 个作废 id），但它的晚到响应
			// 仍然是**合法**的：那不是"不认识的 id"，是保留窗口太小。判据必须是可观察计数。
			const oldest = peer.requestIds[0] as string;
			peer.sendLate(oldest);
			// 两个候选结果都算"已记账"，于是红点落在**计数的最终值**上（而不是 waitFor 超时）：
			// 缺陷态是 violations 涨、evictedLate 不动。
			await waitFor(() => conn.evictedLateCount > 0 || violations.length > 0);
			expect(conn.evictedLateCount, "淘汰水位内的晚到帧必须进独立计数").toBe(1);
			expect(violations, `淘汰水位内的晚到帧被算成协议违规：${JSON.stringify(violations)}`).toEqual(
				[]
			);

			// 域外同形反证：真不认识的 id 依旧计协议违规（"分账"不是"不再记账"）。
			peer.sendLate("stranger-id");
			await waitFor(() => violations.length === 1);
			expect(conn.evictedLateCount).toBe(1);
		}
	);
});
