/**
 * 结构化故障病因守卫（pi-onedev#171；根因票 #162 的插件侧仪器）。
 *
 * ---------------------------------------------------------------------------
 * 病史：一句 `fetch failed` 吃掉五种病因
 * ---------------------------------------------------------------------------
 * DNS 不解析、端口没监听、TLS 握手失败、请求超时、调用方取消——五种**行动路线完全不同**
 * 的故障，在 Node 的 fetch 里全部塌缩成 `TypeError: fetch failed`，真因藏在 `err.cause`
 * 链里（undici 常再包一层 `AggregateError`）。本文件用**真实网络条件**（一个真的关掉的
 * 端口、一个真的不存在的域名 `.invalid` TLD、一个真的 401 服务）钉住分类结果，不做 mock：
 * mock 只能证明"我按我以为的形状解析了"，证明不了"Node 真的这样报错"。
 *
 * 同时钉住兼容红线：
 *   - `errorEnvelope()` 仍是 `{status, code, message, hint?}` 四键，**cause 不进信封**；
 *   - 病因 message 与错误 message 都**不含 token**（脱敏在客户端 mask 之后）。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
import { errorEnvelope } from "../src/errors.js";
import { OneDevError } from "../src/runtime/error.js";
import type { ResolvedAccount } from "../src/types.js";

/** 长度 ≥ 8：`sanitize()` 只脱敏 8 字符以上的秘密，短 token 测不出泄漏。 */
const TOKEN = "sup3r-secret-token-0123456789";

const servers: http.Server[] = [];
const clients: DirectOneDevClient[] = [];

afterEach(async () => {
	for (const cli of clients.splice(0)) cli.dispose();
	for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function client(server: string): DirectOneDevClient {
	const account: ResolvedAccount = { name: "failure-probe", server, token: TOKEN };
	const cli = new DirectOneDevClient(account);
	clients.push(cli);
	return cli;
}

/** 起一个真实服务器拿端口，然后**关掉**它：得到一个确定没人监听的端口。 */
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
	const port = (server.address() as AddressInfo).port;
	return `http://127.0.0.1:${port}`;
}

async function capture(promise: Promise<unknown>): Promise<OneDevError> {
	try {
		await promise;
	} catch (err) {
		if (err instanceof OneDevError) return err;
		throw err;
	}
	throw new Error("expected the call to reject, but it resolved");
}

describe("guard: 结构化故障病因（pi-onedev#171）", () => {
	it("关闭的端口 ⇒ CONNECTION_REFUSED / connect / attempts=1，且消息不含 token", async () => {
		const base = await closedPortBase();
		const err = await capture(client(base).get("/users/me"));

		expect(err.cause).toBeDefined();
		expect(err.cause?.code).toBe("CONNECTION_REFUSED");
		expect(err.cause?.phase).toBe("connect");
		expect(err.cause?.attempts).toBe(1); // 本轮无重试：真的只尝试了一次
		// 脱敏：客户端 mask() 必须吃掉 token（错误消息与病因消息都不许漏）。
		expect(err.message).not.toContain(TOKEN);
		expect(err.cause?.message).not.toContain(TOKEN);
		expect(err.cause?.message).toContain("ECONNREFUSED");
	});

	it("不存在的域名（.invalid TLD）⇒ DNS_FAILURE / connect（不是笼统的 fetch failed）", async () => {
		const err = await capture(client("http://no-such-host.invalid:8080").get("/users/me"));

		expect(err.cause?.code).toBe("DNS_FAILURE");
		expect(err.cause?.phase).toBe("connect");
		expect(err.cause?.attempts).toBe(1);
		expect(err.cause?.message).not.toContain(TOKEN);
	});

	it("信封逐字段不变：{status, code, message} 三键，cause 不进信封", async () => {
		const base = await closedPortBase();
		const err = await capture(client(base).get("/users/me"));
		const envelope = errorEnvelope(err);

		expect(envelope).toEqual({ status: "error", code: "UNKNOWN", message: err.message });
		expect(Object.keys(envelope).sort()).toEqual(["code", "message", "status"]);
		expect("cause" in envelope).toBe(false);
		expect(JSON.stringify(envelope)).not.toContain(TOKEN);
	});

	it("401 ⇒ 顶层 code AUTH，cause=HTTP_STATUS/response（有响应 ≠ 网络故障）", async () => {
		const base = await startServer(401, "unauthorized");
		const err = await capture(client(base).get("/users/me"));

		expect(err.status).toBe(401);
		expect(errorEnvelope(err).code).toBe("AUTH");
		expect(err.cause?.code).toBe("HTTP_STATUS");
		expect(err.cause?.phase).toBe("response");
		expect(err.cause?.attempts).toBe(1);
		expect(err.message).not.toContain(TOKEN);
	});

	it("500 ⇒ 顶层 code UPSTREAM，cause 仍是 HTTP_STATUS/response", async () => {
		const base = await startServer(500, "boom");
		const err = await capture(client(base).get("/users/me"));

		expect(err.status).toBe(500);
		expect(errorEnvelope(err).code).toBe("UPSTREAM");
		expect(err.cause?.phase).toBe("response");
		expect(err.cause?.code).toBe("HTTP_STATUS");
	});
});
