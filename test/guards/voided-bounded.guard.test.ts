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
 * 轮 4（评委 P2-2）追加的第三件事：**淘汰窗口也必须是一次性的**。淘汰后同一 id 的
 * 「第二次」晚到帧、以及**已被正常应答** id 的重复帧，都必须回到 `onViolation`——否
 * 则早期 id 可被无限重放而永不记违规。同理，被淘汰的 `<id>-cancel` ack 仍属合法晚到
 * （取消风暴下的 ack 不该被算成协议违规）。
 *
 * 🔴 变异自证：把 `this.voided.delete(response.id)` 改回 `has`（不删）⇒ 第 1 个用例红在
 * `protocolViolations === 0`；把有界淘汰删掉 ⇒ 第 2 个用例红在 300 > 上限；
 * 把 `this.evicted.delete(...)` 改回 `has` ⇒ 第 3 个用例红在「第二个淘汰帧」的违规计数；
 * 让淘汰只登记原 id、丢掉 `-cancel` 分支 ⇒ 第 4 个用例红在 cancel ack 被记成违规；
 * 删掉 `markEvicted` 的 `while (size > VOIDED_ID_LIMIT)` ⇒ 第 5 个用例红在「被挤出第二层
 * 窗口的老 id 仍被算成合法晚到」（轮 4 评审 P1-1 / M-A 实测逃逸，本用例补上）；把溢出标注改成
 * 无条件拼接 ⇒ 第 3 个用例的负控红在「窗口没溢出却挂 `(window overflow possible)`」。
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
	/** hello 帧的 id：**已被正常应答**的 id（它的重复帧必须计违规，轮 4 / P2-2 机理①）。 */
	helloId: string;
	/** 收到过的 cancel 帧 id（`<requestId>-cancel`）。 */
	cancelIds: string[];
	cancelAcks: number;
	/** 是否回 cancel 的 ack（false 可制造"被淘汰的 cancelId"，轮 4 / P2-2 机理②）。 */
	ackCancels: boolean;
	/** 补发某 id 的晚到响应（模拟"取消后上游才回来"）。 */
	sendLate: (id: string) => void;
}

async function startPeer(prefix: string): Promise<Peer> {
	const tmp = tempSocketPath(prefix);
	cleanups.push(() => tmp.cleanup());
	const peer: Peer = {
		socketPath: tmp.socketPath,
		requestIds: [],
		helloId: "",
		cancelIds: [],
		cancelAcks: 0,
		ackCancels: true,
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
					peer.helloId = String(frame.id);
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
					peer.cancelIds.push(String(frame.id));
					if (!peer.ackCancels) continue;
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
		// `cancelAcks` 只证明**对端写了** ack；客户端 `handleLine` 可能还没消费它——并行门禁
		// 负载下这是真实的竞态（轮 4 实测：gate run1 在 27ms 处读到 2 而不是 1）。所以等的是
		// **客户端侧**的消费结果，再断言。判据本身（cancelId 被释放、原 id 仍在等）不变。
		await waitFor(() => conn.voidedCount === 1);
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

			// 🔴 机理①（轮 4 / P2-2）：同一个被淘汰 id 的**第二帧**不再属于任何保留窗口 ⇒ 必须
			// 回到协议违规。轮 3 的 `seq <= evictedThrough` 只回答"这个序号发过"，回答不了
			// "这是第一次晚到"，于是重复帧永远落在 lateAfter 分账里 ⇒ 早期 id 可无限重放。
			peer.sendLate(oldest);
			// 两个候选结果都算"已记账"，于是红点落在**断言行**上（而不是 waitFor 超时）：
			// 缺陷态是 evictedLate 涨、violations 不动。
			await waitFor(() => violations.length > 0 || conn.evictedLateCount > 1);
			expect(conn.evictedLateCount, "重复的淘汰帧不得再记进 lateAfter 分账").toBe(1);
			expect(violations, "同一个被淘汰 id 的第二帧必须计协议违规").toHaveLength(1);

			// 机理①另一半：**已被正常应答**的 id（握手 hello，序号最小、且从未作废）的重复帧
			// 同样必须计违规——序号水位会让它永久落进"合法晚到"。
			peer.sendLate(peer.helloId);
			await waitFor(() => violations.length > 1 || conn.evictedLateCount > 2);
			expect(conn.evictedLateCount, "已被正常应答 id 的重复帧不得进 lateAfter 分账").toBe(1);

			// 域外同形反证：真不认识的 id 依旧计协议违规（"分账"不是"不再记账"）。
			peer.sendLate("stranger-id");
			await waitFor(() => violations.length === 3);
			expect(conn.evictedLateCount).toBe(1);
			// 负控（轮 4 / W-6）：本例只越过保留窗口 16 次 ⇒ 淘汰窗口进了 16 条、远未到 256 格，
			// **从未丢过 id**。此时违规消息不得挂溢出标注，否则标注本身没有判别力。
			expect(violations.at(-1), "窗口未溢出却挂了溢出标注：标注失去判别力").not.toContain(
				"window overflow possible"
			);
		}
	);

	// 分账的另一半（轮 4 / P2-2 机理②）：**被淘汰的 `<id>-cancel` ack** 仍是一次性合法晚到帧。
	// 轮 3 里这条分支只活在 `seqOf` 的正则 `(?:-cancel)?` 里，删掉它本文件 3/3 全绿
	// ⇒ 无用例钉住（评审 M-2 实测逃逸）。这里用"对端不回第一次取消的 ack"的真实形态把它钉住。
	it(
		"被淘汰的 `<id>-cancel` ack：算淘汰窗口晚到、不记违规（轮 4 / P2-2 机理②）",
		{ timeout: 60_000 },
		async () => {
			const peer = await startPeer("pi-onedev-w2-vd-evict-cancel-");
			const violations: string[] = [];
			const conn = await openConn(peer, (reason) => violations.push(reason));

			// 第 1 次取消的 ack 被对端丢弃（长命连接里"上游还没回来"的真实形态）⇒ 它的
			// cancelId 留在保留窗口里，随后被后面的取消挤出窗口。
			peer.ackCancels = false;
			const first = new AbortController();
			const firstInflight = conn.call("request", requestPayload(), { signal: first.signal });
			await waitFor(() => peer.requestIds.length === 1);
			first.abort();
			await firstInflight.catch(() => cancelledError());
			await waitFor(() => peer.cancelIds.length === 1);
			peer.ackCancels = true;

			const cycles = VOIDED_ID_LIMIT + 16;
			for (let i = 0; i < cycles; i += 1) {
				const ac = new AbortController();
				const inflight = conn.call("request", requestPayload(), { signal: ac.signal });
				await waitFor(() => peer.requestIds.length === i + 2);
				ac.abort();
				await inflight.catch(() => cancelledError());
				await waitFor(() => peer.cancelAcks === i + 1);
			}
			expect(conn.voidedCount).toBeLessThanOrEqual(VOIDED_ID_LIMIT);

			// 那个早被挤出保留窗口的 cancelId 的 ack 现在才回来：合法晚到 ⇒ 进独立计数，
			// violations 一动不动（缺陷态是 violations 涨、evictedLate 不动）。
			const staleCancelId = peer.cancelIds[0] as string;
			peer.sendLate(staleCancelId);
			await waitFor(() => conn.evictedLateCount > 0 || violations.length > 0);
			expect(
				violations,
				`淘汰窗口内的 cancel ack 被算成协议违规：${JSON.stringify(violations)}`
			).toEqual([]);
			expect(conn.evictedLateCount, "淘汰窗口内的 cancel ack 必须进独立计数").toBe(1);
		}
	);

	// 第二层窗口（`evicted`）**自己**也必须是有界的（pi-onedev#172 轮 4 评审 P1-1 / M-A 逃逸）。
	// 病史：删掉 `markEvicted` 的 `while (size > VOIDED_ID_LIMIT)` 后本文件 4/4 仍全绿 ——
	// `evicted` 只在对端回该 id 时才删，而 `voided` 每次溢出都登记 ⇒ 528 次取消后集合持有
	// 273 条 id、长命连接上无界增长（轮 2 / P2-3 要消灭的泄漏在新窗口原样复现）。
	// 判据是可观察计数：第二层窗口的 FIFO 边界把最早 17 条挤出，它们回到违规；仍留在窗口里的
	// 第 271 条仍是合法晚到。有界 / 无界实现下这两条断言会翻面（见 `mutations-r5` 的 M-4）。
	it(
		"第二层窗口自身有界：挤出去的 id 回到违规，仍在窗口里的仍算晚到",
		{ timeout: 60_000 },
		async () => {
			const peer = await startPeer("pi-onedev-w2-vd-evict-bound-");
			const violations: string[] = [];
			const conn = await openConn(peer, (reason) => violations.push(reason));
			// 2×上限 + 16 次取消：第一层窗口满后每次取消各有一次溢出（原 id 的登记一次、cancelId
			// 的登记再挤掉一条原 id），cancelId 的 ack 到手即消费 ⇒ 共 273 条进第二层窗口，
			// 而窗口只有 256 格 ⇒ 最早 17 条被挤出**第二层**（dist 探针实测边界：0..16 违规、
			// 17..272 仍算晚到、273.. 留在第一层窗口）。
			const cycles = VOIDED_ID_LIMIT * 2 + 16;
			for (let i = 0; i < cycles; i += 1) {
				const ac = new AbortController();
				const inflight = conn.call("request", requestPayload(), { signal: ac.signal });
				await waitFor(() => peer.requestIds.length === i + 1);
				ac.abort();
				await inflight.catch(() => cancelledError());
				await waitFor(() => peer.cancelAcks === i + 1);
			}
			// 等客户端侧把全部 cancel ack 消费完：第一层窗口的稳态是 `上限 - 1`（每次取消的最后
			// 一次登记会挤掉一条原 id，ack 又删掉 cancelId 本身）。等到它才是"溢出全部发生"。
			await waitFor(() => conn.voidedCount === VOIDED_ID_LIMIT - 1);

			// ① 最早那条 id 已被**两层**窗口挤出去 ⇒ 违规（不是"合法晚到"）。无界实现下它会
			// 落在 evictedLate，红点就在下面两行；有界实现下必须回到违规并标注可能溢出。
			// （无界实现 = 删掉 `markEvicted` 的 while ⇒ 273 条全留着，index 0 变成"合法晚到"。）
			const dropped = peer.requestIds[0] as string;
			peer.sendLate(dropped);
			await waitFor(() => violations.length > 0 || conn.evictedLateCount > 0);
			expect(conn.evictedLateCount, "被挤出第二层窗口的帧不得再进晚到分账").toBe(0);
			expect(violations, "两层窗口都挤出去的 id 必须回到协议违规").toHaveLength(1);
			expect(violations[0], "窗口溢出后的违规消息必须可区分（W-6）").toContain(
				"window overflow possible"
			);

			// ② 最后一条被挤进第二层窗口的 id（第 271 条）：它**仍在**窗口里 ⇒ 合法晚到，
			// 违规计数一动不动。这条负控防止把窗口改成"一溢出就整窗作废"的过度修正。
			const stillEvicted = peer.requestIds[cycles - VOIDED_ID_LIMIT - 1] as string;
			peer.sendLate(stillEvicted);
			await waitFor(() => conn.evictedLateCount > 0 || violations.length > 1);
			expect(conn.evictedLateCount, "仍在第二层窗口里的 id 必须算合法晚到").toBe(1);
			expect(violations, "仍在第二层窗口里的 id 不得被算成违规").toHaveLength(1);
		}
	);
});
