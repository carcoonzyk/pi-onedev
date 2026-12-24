/**
 * 判据：落盘下载通道的**字节/限额/TTL**（pi-onedev#192；决议 #187 Q1=B）。
 *
 * 三条判据各有病史：
 *  1. **Content-Length 预检**：服务端 `AttachmentResource` 会先写 content-length，因此超大文件不该
 *     等到第 1 个字节落盘才被拒；预检失败必须**零写入**。
 *  2. **写入中计数**：content-length 可以缺失/撒谎（chunked），所以边写边计，超限立即中止并清理；
 *     断言「上游连接被真的掐断」而不是「收完 3 MiB 再丢掉」。
 *  3. **TTL 清扫**：临时根会残留崩溃进程的目录；daemon 启动 + 每次下载前清扫 1h 前的条目。
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
} from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OneDevError } from "../src/runtime/error.js";
import {
	DOWNLOAD_TTL_MS,
	MAX_DOWNLOAD_BYTES,
	downloadSiteFile,
	resolveDownloadRoot,
	sweepDownloadRoot,
} from "../src/runtime/site-download.js";

const roots = new Set<string>();
function freshRoot(): string {
	const dir = mkdtempSync(path.join("/mnt/tmp", "pi-onedev-dl-"));
	roots.add(dir);
	return dir;
}
afterAll(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

interface Served {
	base: string;
	requests: { path: string; authorization: string | null }[];
	aborted: boolean;
	/** 服务端真正喂进 socket 的字节数（证明客户端没有把整个大文件读完）。 */
	sentBytes: number;
	close(): Promise<void>;
}

async function serve(
	handler: (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		ledger: { sentBytes: number }
	) => void
): Promise<Served> {
	const requests: Served["requests"] = [];
	const state = { aborted: false, sentBytes: 0 };
	const server = http.createServer((req, res) => {
		requests.push({ path: req.url ?? "/", authorization: req.headers.authorization ?? null });
		res.on("close", () => {
			// writableFinished 才是"字节真的都刷到 socket 了"；writableEnded 只表示 end() 被调用过
			// （服务端可以在客户端还没读完时就把 4 MiB 排队并 end()）。
			if (!res.writableFinished) state.aborted = true;
		});
		handler(req, res, state);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		base: `http://127.0.0.1:${String(port)}`,
		requests,
		get aborted() {
			return state.aborted;
		},
		get sentBytes() {
			return state.sentBytes;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

const URL_PATH = "/~downloads/projects/11/attachments/uuid-1/report%20(1).bin";

describe("#192 落盘下载：字节往返 / 64 MiB / TTL", () => {
	it("字节、sha256、content-type、文件名逐项来自真实响应", async () => {
		const payload = Buffer.alloc(300 * 1024);
		for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
		const srv = await serve((_req, res) => {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(payload.length),
			});
			res.end(payload);
		});
		const root = freshRoot();
		try {
			const out = await downloadSiteFile({
				server: srv.base,
				sitePath: URL_PATH,
				headers: { authorization: "Basic Zm9vOmJhcg==" },
				root,
			});
			expect(out.bytes).toBe(payload.length);
			expect(out.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
			expect(out.contentType).toBe("application/octet-stream");
			expect(out.fileName).toBe("report (1).bin");
			expect(out.root).toBe(root);
			expect(readFileSync(out.path).equals(payload)).toBe(true);
			// 0700：临时根里是别人的工单附件，不该给同机其它用户读
			expect(statSync(path.dirname(out.path)).mode & 0o777).toBe(0o700);
			// authorization 真的发出去了（否则 401 会伪装成别的失败）
			expect(srv.requests[0]?.authorization).toBe("Basic Zm9vOmJhcg==");
		} finally {
			await srv.close();
		}
	});

	it("Content-Length 预检：零写入就直接拒（64 MiB 客户端护栏）", async () => {
		const srv = await serve((_req, res) => {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(MAX_DOWNLOAD_BYTES + 1),
			});
			res.end();
		});
		const root = freshRoot();
		try {
			await expect(
				downloadSiteFile({ server: srv.base, sitePath: URL_PATH, headers: {}, root })
			).rejects.toThrow(/String|byte|limit|字节/);
			// 临时根里不留下任何本次下载目录（失败即清理）
			expect(readdirSync(root)).toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("写入中计数：撒谎/缺失 content-length 时边写边判，超限中止并清理", async () => {
		const chunk = Buffer.alloc(64 * 1024, 0x41);
		const srv = await serve((_req, res, ledger) => {
			// 不给 content-length（chunked）：预检无从判断，只能靠写入中计数
			res.writeHead(200, { "content-type": "application/octet-stream" });
			// 按背压一块块喂：客户端一旦取消，drain 不会再来、close 会先到（这才是"掐断"的证据）。
			const pump = (): void => {
				if (res.destroyed || res.writableEnded) return;
				ledger.sentBytes += chunk.length;
				if (ledger.sentBytes > 8 * 1024 * 1024) {
					res.end();
					return;
				}
				if (res.write(chunk)) setImmediate(pump);
				else res.once("drain", pump);
			};
			pump();
		});
		const root = freshRoot();
		try {
			await expect(
				downloadSiteFile({
					server: srv.base,
					sitePath: URL_PATH,
					headers: {},
					root,
					maxBytes: 1024 * 1024,
				})
			).rejects.toThrow(/byte|limit|字节/);
			expect(readdirSync(root)).toEqual([]);
			// 「收完 3 MiB 再判」不算判据：上游连接必须被真的掐断（close 事件与 drain 谁先到）。
			const deadline = Date.now() + 2000;
			while (!srv.aborted && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 10));
			expect(srv.aborted).toBe(true);
			// 服务端本来要写 8 MiB；被掐断时它没能写完（缓冲里剩下的字节没有"被收完"）。
			expect(srv.sentBytes).toBeLessThan(8 * 1024 * 1024);
		} finally {
			await srv.close();
		}
	});

	it("HTTP 失败：状态码进信封且不留残留目录", async () => {
		const srv = await serve((_req, res) => {
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("not found");
		});
		const root = freshRoot();
		try {
			let caught: unknown;
			try {
				await downloadSiteFile({ server: srv.base, sitePath: URL_PATH, headers: {}, root });
			} catch (err) {
				caught = err;
			}
			expect(caught instanceof OneDevError).toBe(true);
			expect((caught as OneDevError).status).toBe(404);
			expect(readdirSync(root)).toEqual([]);
		} finally {
			await srv.close();
		}
	});

	it("TTL 清扫：1h 前的条目删除，新的保留（daemon 启动 + 每次下载前）", async () => {
		const root = freshRoot();
		const oldDir = path.join(root, "old-download");
		const freshDir = path.join(root, "fresh-download");
		mkdirSync(oldDir);
		mkdirSync(freshDir);
		const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(oldDir, past, past);
		const out = await sweepDownloadRoot(root, { ttlMs: DOWNLOAD_TTL_MS });
		expect(out).toEqual({ removed: 1, kept: 1 });
		expect(existsSync(oldDir)).toBe(false);
		expect(existsSync(freshDir)).toBe(true);
	});

	it("常量单一事实源：64 MiB / 1h；临时根可由 env 指定", () => {
		expect(MAX_DOWNLOAD_BYTES).toBe(64 * 1024 * 1024);
		expect(DOWNLOAD_TTL_MS).toBe(60 * 60 * 1000);
		expect(resolveDownloadRoot({})).toBe(path.join(tmpdir(), "pi-onedev-downloads"));
		expect(resolveDownloadRoot({ PI_ONEDEV_DOWNLOAD_ROOT: "/mnt/tmp/dl-root" })).toBe(
			"/mnt/tmp/dl-root"
		);
		// 相对路径不接受：临时根必须是绝对路径（否则 cwd 一变就换了个目录）
		expect(resolveDownloadRoot({ PI_ONEDEV_DOWNLOAD_ROOT: "relative/root" })).toBe(
			path.join(tmpdir(), "pi-onedev-downloads")
		);
	});
});
