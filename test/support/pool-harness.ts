/**
 * 连接池测试夹具（pi-onedev#174；从 daemon-pool.test.ts 抽出，轮 2 / W-2）。
 *
 * 抽出的理由不是"少几行"：那个用例文件已经 501 行（>500 基准），而它前面的 150 行全是
 * 夹具（真实 HTTP server、门闸、URL 绑定、waitFor）。夹具与判据混在一个文件里，会让
 * "这条断言的观测面是什么"淹没在样板里；尺寸门禁对 test/ 豁免，所以这件事只能靠人守。
 *
 * 判据全部打在**真实本地 HTTP 服务器**上（不是替身 handler 的自述）：
 *   - 真实 TCP：`server.on("connection")` 计数 ⇒ 「64 并发 = 恰 16 条连接」是观测事实；
 *   - 真背压：gated 响应下的 active/queued 是池自己报的数字，且被拒绝的请求从不到达上游；
 *   - 真重试：上游收到的次数就是尝试次数（写请求恒 1，GET 有界）；
 *   - 真代理：本地 forward proxy 收到的绝对 URI 就是"走了代理"的证据。
 * 代理夹具留在用例文件里：只有代理那组用例用它，且它与"真实 CONNECT"的判据强耦合。
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { type PoolOptions, createPool } from "../../src/daemon/pool.js";
import { type HttpTransport, attemptsOf } from "../../src/runtime/transport.js";

interface Wire {
	base: string;
	paths: string[];
	accepts: number;
	/** 服务器侧观测到的最大并发（同一时刻已收到、未回完的请求数）。 */
	maxConcurrent: number;
	close(): Promise<void>;
	openConnections(): Promise<number>;
}

export type Route = (path: string, res: http.ServerResponse, req: http.IncomingMessage) => boolean;

/** 起一个真实 HTTP 服务器；`route` 返回 false 时由夹具回 404。（模块私有：唯一入口是夹具。） */
async function startWire(route: Route): Promise<Wire> {
	let concurrent = 0;
	const wire: Wire = {
		base: "",
		paths: [],
		accepts: 0,
		maxConcurrent: 0,
		close: async () => {},
		openConnections: async () => 0,
	};
	const server = http.createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://wire").pathname;
		wire.paths.push(path);
		concurrent += 1;
		wire.maxConcurrent = Math.max(wire.maxConcurrent, concurrent);
		res.on("close", () => {
			concurrent -= 1;
		});
		if (!route(path, res, req)) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "no route" }));
		}
	});
	server.on("connection", () => {
		wire.accepts += 1;
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	wire.base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	wire.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	wire.openConnections = () =>
		new Promise<number>((resolve) => server.getConnections((_err, n) => resolve(n)));
	return wire;
}

export interface PoolFixture {
	/** 起一个被夹具接管的真实服务器（cleanup 时一并关闭）。 */
	wire(route: Route): Promise<Wire>;
	/** 建一个指向该 wire 的池（cleanup 时一并关闭）；绑定 base 而不是把 URL 塞进池的公共面。 */
	pool(wire: Wire, opts?: PoolOptions): HttpTransport;
	/** 发一次请求并**读完响应体**（不读体时 undici 不会把连接还回 keep-alive 池）。 */
	send(
		pool: HttpTransport,
		path: string,
		init?: { method?: string; body?: string; signal?: AbortSignal }
	): Promise<{ status: number; attempts: number }>;
	cleanup(): Promise<void>;
}

export function createPoolFixture(): PoolFixture {
	const pools: HttpTransport[] = [];
	const wires: Wire[] = [];
	const bases = new WeakMap<HttpTransport, string>();
	return {
		async wire(route: Route): Promise<Wire> {
			const wire = await startWire(route);
			wires.push(wire);
			return wire;
		},
		pool(wire: Wire, opts: PoolOptions = {}): HttpTransport {
			const pool = createPool({ env: {}, retryBaseMs: 5, ...opts });
			bases.set(pool, wire.base);
			pools.push(pool);
			return pool;
		},
		async send(pool, path, init = {}) {
			const res = await pool.fetch(`${bases.get(pool) ?? ""}${path}`, init);
			await res.text();
			return { status: res.status, attempts: attemptsOf(res) };
		},
		async cleanup(): Promise<void> {
			// 先关池再关服务器：池不关，服务端的 socket 还在，server.close() 会一直等。
			await Promise.all(pools.splice(0).map((p) => p.close()));
			await Promise.all(wires.splice(0).map((w) => w.close()));
		},
	};
}

export function ok(res: http.ServerResponse, body: unknown = { ok: true }, status = 200): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/**
 * 粘性门闸：放行前到达的请求挂起，放行后到达的请求**立即**完成。
 *
 * 🔴 病史：早先写成"放行时把当前挂起的都打开"（一次性 splice），在整仓并行跑时，
 * 排队中的那个请求在放行**之后**才真正发出，于是没有人再放行它 ⇒ 用例 5s 超时。
 * 判据必须对到达顺序不敏感（不是靠"跑得快"）。
 */
export function stickyGate(): { route: Route; release(): void } {
	let released = false;
	const pending: Array<() => void> = [];
	return {
		route: (_path, res) => {
			if (released) ok(res);
			else pending.push(() => ok(res));
			return true;
		},
		release: () => {
			released = true;
			for (const open of pending.splice(0)) open();
		},
	};
}

export function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay(5);
	}
	throw new Error("waitFor: 条件在预算内没有成立");
}

export function causeOf(err: unknown): { code?: string; phase?: string; attempts?: number } {
	return (err as { cause?: { code?: string; phase?: string; attempts?: number } }).cause ?? {};
}
