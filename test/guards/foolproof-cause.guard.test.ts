/**
 * 守卫：`withFoolproof` 的病因传播（pi-onedev#171 轮 2，修轮 1 的 P1-2）。
 *
 * ---------------------------------------------------------------------------
 * 病史（轮 1 reviewer 的原子变异 C）
 * ---------------------------------------------------------------------------
 * `src/errors.ts` 的 `withFoolproof` 是**翻译层**：业务/批量路径经过它之后拿到的是
 * 一句中文 foolproof 文案。轮 1 给这里加了 `...(cause ? { cause } : {})`，但**零断言**：
 * 把这行删掉，7 个文件 30 个用例全绿。后果不是"文案变了"，而是 **W6 doctor 在真实路径上
 * 永远拿不到病因**——直连 client 的单测看得见 cause，生产里工具层的错误对象看不见。
 *
 * ---------------------------------------------------------------------------
 * 为什么必须走"生产同形"路径
 * ---------------------------------------------------------------------------
 * `withFoolproof(直接抛一个现成 OneDevError)` 只能证明"我把对象搬过去了"，
 * 证明不了真实故障链。所以这里用**真实网络条件**：
 *   - 一个真的监听过后被关掉的端口 ⇒ 真的 `fetch failed` ⇒ 真的 cause 链；
 *   - 一个真的回 401 的本地 HTTP 服务器 ⇒ 真的有响应状态。
 * 两条都经过 `withFoolproof` 这道翻译层，再逐字段点名 `{translated, cause.code, cause.phase}`。
 *
 * 🔴 破坏性证明靶点：删掉 `src/errors.ts` 的 `...(cause ? { cause } : {})`，
 * 本文件必须红在 `expect(err.cause?.code)` 那一行（不是红在文案断言上）。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../../src/client.js";
import { errorEnvelope, withFoolproof } from "../../src/errors.js";
import { OneDevError } from "../../src/runtime/error.js";
import type { ResolvedAccount } from "../../src/types.js";

/** 长度 ≥ 8：`sanitize()` 只脱敏 8 字符以上的秘密。 */
const TOKEN = "w1-foolproof-token-0123456789";

const servers: http.Server[] = [];
const clients: DirectOneDevClient[] = [];

afterEach(async () => {
	for (const cli of clients.splice(0)) cli.dispose();
	for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function client(server: string): DirectOneDevClient {
	const account: ResolvedAccount = { name: "foolproof-probe", server, token: TOKEN };
	const cli = new DirectOneDevClient(account);
	clients.push(cli);
	return cli;
}

async function closedPortBase(): Promise<string> {
	const server = http.createServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	await new Promise<void>((r) => server.close(() => r()));
	return `http://127.0.0.1:${port}`;
}

async function startServer(status: number, body: string): Promise<string> {
	const server = http.createServer((_req, res) => {
		res.writeHead(status, { "content-type": "text/plain" });
		res.end(body);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	servers.push(server);
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function viaFoolproof(promise: Promise<unknown>): Promise<OneDevError> {
	try {
		await withFoolproof(async () => promise);
	} catch (err) {
		if (err instanceof OneDevError) return err;
		throw err;
	}
	throw new Error("expected withFoolproof to reject, but it resolved");
}

describe("guard: withFoolproof 病因传播（pi-onedev#171 轮 2 / P1-2）", () => {
	it("关闭端口经翻译层 ⇒ translated=true 且 cause 仍是 CONNECTION_REFUSED/connect", async () => {
		const err = await viaFoolproof(client(await closedPortBase()).get("/users/me"));

		// 1) 真的被翻译过（不是把原错误原样抛回）。
		expect(err.translated).toBe(true);
		// 2) 🔴 病因跟着翻译层走完（删掉 cause 传播 ⇒ 这三行里第一行就红）。
		expect(err.cause?.code).toBe("CONNECTION_REFUSED");
		expect(err.cause?.phase).toBe("connect");
		expect(err.cause?.attempts).toBe(1);
		// 3) 翻译后的文案与病因消息都不许漏 token。
		expect(err.message).not.toContain(TOKEN);
		expect(err.cause?.message).not.toContain(TOKEN);
		expect(err.cause?.message).toContain("ECONNREFUSED");
	});

	it("HTTP 401 经翻译层 ⇒ cause 仍是 HTTP_STATUS/response，status/code 不丢", async () => {
		const base = await startServer(401, "unauthorized");
		const err = await viaFoolproof(client(base).get("/users/me"));

		expect(err.translated).toBe(true);
		expect(err.status).toBe(401);
		// 🔴 pi-onedev#181 轮 5：翻译层改成**原地翻译**（不重建对象），于是不再在翻译时"钉"一份
		// `code` 副本；判据移到**信封**上 —— 那才是调用方唯一可分支的面，答案仍是 AUTH
		//（`errorEnvelope` → `classifyErrorCode` 的单一判据）。断言强度不变：status 与 code 两件事
		// 各自仍被点名。
		expect(errorEnvelope(err).code).toBe("AUTH");
		// 有响应 ≠ 网络故障：阶段必须还是 response。
		expect(err.cause?.code).toBe("HTTP_STATUS");
		expect(err.cause?.phase).toBe("response");
		// 翻译确实发生了（401 有专门的中文指引），而信封仍是三键、不含 cause。
		expect(err.message).toContain("认证失败");
		expect(Object.keys(errorEnvelope(err)).sort()).toEqual(["code", "message", "status"]);
		expect("cause" in errorEnvelope(err)).toBe(false);
	});
});
