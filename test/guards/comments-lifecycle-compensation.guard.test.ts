/**
 * 守卫：评论 edit / delete 的**补偿写失败**（pi-onedev#181 轮 4 / review r3 的 P1-2 + P2-1）。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * 这两个分支在轮 3 才接上翻译层（当时的形态是重建 `translatedError(err, …)`），但 `test/` 里没有任何用例
 * 执行过它们（`grep -rn "editComment|deleteComment" test/` = 0）：`comment-edit` / `comment-delete`
 * 两个守卫只覆盖**成功路径与前置拒写**，补偿写永远是成功的。于是"把这两处消费调用删掉"
 * 门禁依然全绿 —— 这正是 P4 判据（保留事实源、只删一处消费调用、门禁仍绿 ⇒ P1）。
 *
 * 🔴 轮 5（#181）：这两处分支改成**原地翻译**，于是用例多一条结构性断言 —— 抛出的
 * 必须是夹具扔出来的**那个实例**（`toBe`）。重建 ⇒ 身份断言当场红，cause/code 再也
 * 不可能在重建点上被下一代写丢。
 *
 * 判据（两条站点 × 两种失败原因，逐条钉死，不是只跑一条代表路径）：
 *   1. **补偿写失败必须带着病因出信封**：`cause.code` 原样保留（取消就是 CANCELLED、上游 5xx
 *      就是 HTTP_STATUS），信封文案点名"编辑已生效 / 已硬删除 + 补偿没落地"的唯一事实；
 *   2. **三面同源（P2-1）**：同一失败在进程内信封、wire（`serializeError`）与客户端重建
 *      （`errorFromWire` → `errorEnvelope`）上必须是**同一个答案**。曾经进程内是 UPSTREAM
 *      而 wire 是 CANCELLED —— 生产只走 UDS，所以调用方拿到的是后一个，前一个纯属自欺；
 *   3. **回滚真的发生了**：编辑的补偿失败 ⇒ 旧文被写回（回读确认），不留"无痕篡改"。
 */
import { describe, expect, it } from "vitest";

import type { OneDevClient } from "../../src/client.js";
import { DELETE_ENABLE_ENV, deleteComment, editComment } from "../../src/comments-lifecycle.js";
import { errorEnvelope } from "../../src/errors.js";
import {
	cancelledError,
	errorFromWire,
	protocolError,
	serializeError,
} from "../../src/protocol/errors.js";
import { OneDevError } from "../../src/runtime/error.js";

const ISSUE_ID = 42;
const NUMBER = 2;
const ME = 1;
const COMMENT_ID = 5;
const OLD_CONTENT = "旧文正文";
const NEW_CONTENT = "新正文";
const DELETE_REASON = "误发评论，原文已无保留价值";
const DELETE_ENV = { [DELETE_ENABLE_ENV]: "1" } as NodeJS.ProcessEnv;

/** 夹具记录到的 wire 事实（唯一真相源：评论表现在只在这个对象里）。 */
interface Wire {
	/** 逐条调用痕迹（`<member> <第一实参>`），用来证明"回滚被调用过"这类**顺序事实**。 */
	calls: string[];
	content: string;
	deleted: boolean;
}

/**
 * 脚本化 Proxy 客户端：只认下面这些成员，**认不出就抛**。
 *
 * 用 Proxy 而不是手写对象：业务层新增一次上游调用时，夹具当场炸在"未预期成员"上，
 * 而不是让用例因为拿不到数据而"恰好变绿"（SITES 夹具同一套纪律）。
 */
function scriptedClient(opts: { failCreateWith?: () => unknown } = {}): {
	cli: OneDevClient;
	wire: Wire;
} {
	const wire: Wire = { calls: [], content: OLD_CONTENT, deleted: false };
	const handlers: Record<string, (...args: unknown[]) => unknown> = {
		me: () => ({ id: ME, name: "me" }),
		// resolveIssue → listIssues → getPagedResult（issue 命中，无需 id 空间回退）
		getPagedResult: () => ({
			items: [{ id: ISSUE_ID, number: NUMBER, projectId: 7, project: "demo/proj" }],
			exhausted: true,
			completeness: { returned: 1, truncated: false },
		}),
		get: (path) => {
			wire.calls.push(`get ${String(path)}`);
			if (path === `/issue-comments/${String(COMMENT_ID)}`)
				return {
					id: COMMENT_ID,
					userId: ME,
					issueId: ISSUE_ID,
					content: wire.content,
					revisionCount: 1,
				};
			throw new Error(`未预期的 GET ${String(path)}`);
		},
		post: (path, body) => {
			wire.calls.push(`post ${String(path)}`);
			if (path === `/issue-comments/${String(COMMENT_ID)}`) {
				wire.content = String(body);
				return {};
			}
			if (path === "/issue-comments") {
				// 补偿写（更正评论 / 墓碑）：这里就是被测站点要拦的那一次失败。
				if (opts.failCreateWith !== undefined) throw opts.failCreateWith();
				return 9001;
			}
			throw new Error(`未预期的 POST ${String(path)}`);
		},
		del: (path) => {
			wire.calls.push(`del ${String(path)}`);
			wire.deleted = true;
			return {};
		},
	};
	const cli = new Proxy({} as Record<string, unknown>, {
		// `then` 必须是 undefined：否则 Promise 链会把客户端当 thenable 展开。
		get: (_target, prop) => {
			if (prop === "then") return undefined;
			const handler = handlers[String(prop)];
			if (handler === undefined)
				throw new Error(`夹具不认识客户端成员 ${String(prop)}：用例不得靠它"恰好变绿"`);
			return (...args: unknown[]) => handler(...args);
		},
	}) as unknown as OneDevClient;
	return { cli, wire };
}

/** 跑一次并收下 OneDevError（站点必须结构化失败，不允许裸抛）。 */
async function capture(run: () => Promise<unknown>): Promise<OneDevError> {
	const err = await run().catch((e: unknown) => e);
	expect(err, "该站点没有以 OneDevError 失败").toBeInstanceOf(OneDevError);
	return err as OneDevError;
}

/**
 * 🔴 P2-1 的判据：**一个答案**。
 *
 * 进程内信封（工具层实际返回的）与 wire 往返后的信封（经 daemon 的生产形态）必须逐字段
 * 相等。上游只搬病因（`cause.code`），信封的 code 由同一份判据从病因推出 —— 任何站点再
 * 想"故意记成别的 code"，这条断言当场红。
 */
function expectOneAnswer(err: OneDevError): ReturnType<typeof errorEnvelope> {
	const inProcess = errorEnvelope(err);
	const body = serializeError(err, (text) => text);
	const rebuilt = errorEnvelope(errorFromWire(body));
	expect(rebuilt, `同一失败在 wire 上给了另一个答案（wire code=${String(body.code)}）`).toEqual(
		inProcess
	);
	return inProcess;
}

describe("guard: 评论补偿写失败（edit 更正 / delete 墓碑）一个答案 + 病因不丢（pi-onedev#181）", () => {
	it("edit：更正评论被取消 ⇒ 回滚旧文且信封 CANCELLED（三面同源）", async () => {
		const failure = cancelledError();
		const { cli, wire } = scriptedClient({ failCreateWith: () => failure });
		const err = await capture(() =>
			editComment(cli, { ref: "demo/proj#2", commentId: COMMENT_ID, content: NEW_CONTENT })
		);
		const envelope = expectOneAnswer(err);
		expect(envelope.code).toBe("CANCELLED");
		expect(envelope.message).toContain("更正评论写入失败");
		expect(envelope.message).toContain("回滚旧文成功");
		expect(envelope.hint).toBe("编辑必须与更正评论成对落地；单边成功即破坏可追溯性");
		expect(err.cause?.code, "诊断面的病因也被丢了").toBe("CANCELLED");
		// 回滚真的发生了：编辑那一次 POST 之后又写回旧文，最终账本内容 == 旧文。
		expect(
			wire.calls.filter((c) => c === `post /issue-comments/${String(COMMENT_ID)}`)
		).toHaveLength(2);
		expect(wire.content).toBe(OLD_CONTENT);
		// 🔴 身份不变：翻译层原地改文案，不新建对象 ⇒ cause/code 物理上还在。
		expect(err, "翻译层重建了错误对象（重建点上 cause/code 就可能被写丢）").toBe(failure);
	});

	it("edit：更正评论 HTTP 503 ⇒ 回滚旧文且信封 UPSTREAM（三面同源）", async () => {
		const failure = protocolError("HTTP_STATUS", "upstream 503", { status: 503 });
		const { cli, wire } = scriptedClient({ failCreateWith: () => failure });
		const err = await capture(() =>
			editComment(cli, { ref: "demo/proj#2", commentId: COMMENT_ID, content: NEW_CONTENT })
		);
		const envelope = expectOneAnswer(err);
		expect(envelope.code).toBe("UPSTREAM");
		expect(envelope.message).toContain("更正评论写入失败");
		expect(err.cause?.code).toBe("HTTP_STATUS");
		expect(wire.content).toBe(OLD_CONTENT);
		expect(err, "翻译层重建了错误对象（重建点上 cause/code 就可能被写丢）").toBe(failure);
	});

	it("delete：墓碑写入被取消 ⇒ 删除已落地且信封 CANCELLED（三面同源）", async () => {
		const failure = cancelledError();
		const { cli, wire } = scriptedClient({ failCreateWith: () => failure });
		const err = await capture(() =>
			deleteComment(
				cli,
				{ ref: "demo/proj#2", commentId: COMMENT_ID, reason: DELETE_REASON },
				DELETE_ENV
			)
		);
		const envelope = expectOneAnswer(err);
		expect(envelope.code).toBe("CANCELLED");
		expect(envelope.message).toContain("墓碑写入失败");
		expect(envelope.message).toContain(`评论 #${String(COMMENT_ID)} 已硬删除`);
		expect(envelope.message, "墓碑没落地 = 这次删除零痕迹，必须在文案里点名").toContain(
			"无任何痕迹"
		);
		expect(envelope.hint).toBe("删除不可逆；墓碑是唯一痕迹，必须在同一次调用里落地");
		expect(err.cause?.code).toBe("CANCELLED");
		expect(wire.deleted, "夹具里删除没有被执行 —— 用例覆盖的不是补偿分支").toBe(true);
		expect(err, "翻译层重建了错误对象（重建点上 cause/code 就可能被写丢）").toBe(failure);
	});

	it("delete：墓碑写入 HTTP 503 ⇒ 删除已落地且信封 UPSTREAM（三面同源）", async () => {
		const failure = protocolError("HTTP_STATUS", "upstream 503", { status: 503 });
		const { cli, wire } = scriptedClient({ failCreateWith: () => failure });
		const err = await capture(() =>
			deleteComment(
				cli,
				{ ref: "demo/proj#2", commentId: COMMENT_ID, reason: DELETE_REASON },
				DELETE_ENV
			)
		);
		const envelope = expectOneAnswer(err);
		expect(envelope.code).toBe("UPSTREAM");
		expect(envelope.message).toContain("墓碑写入失败");
		expect(err.cause?.code).toBe("HTTP_STATUS");
		expect(wire.deleted).toBe(true);
		expect(err, "翻译层重建了错误对象（重建点上 cause/code 就可能被写丢）").toBe(failure);
	});
});
