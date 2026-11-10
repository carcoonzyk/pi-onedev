/**
 * R2 #14 — batch paths must NOT double-translate an already-translated
 * OneDevError. Single ops (withFoolproof / addComment / addLink) wrap raw
 * errors into OneDevError with foolproof text; the batch catch used to run
 * translateError on that again, nesting guidance like
 * "认证失败：… 原始错误: 认证失败：… 原始错误: …".
 * Runs against built dist/ (`npm run build` first).
 */
import http from "node:http";
import { describe, expect, it } from "vitest";
import { startBusinessClient, stopServer } from "./support/business-runtime-fixture.js";

const { DirectOneDevClient, OneDevError } = await import(
	new URL("../dist/client.js", import.meta.url).pathname
);
const { createIssuesBatch } = await import(new URL("../dist/issues.js", import.meta.url).pathname);
const { addCommentsBatch } = await import(new URL("../dist/comments.js", import.meta.url).pathname);

describe("batch error translation (#14)", () => {
	it("uses an already-translated OneDevError verbatim in createIssuesBatch", async () => {
		const translated = new OneDevError(
			"项目未找到：请检查 project 路径是否正确。原始错误: HTTP 404: nope",
			404,
			true
		);
		const batch = await createIssuesBatch(
			{} as InstanceType<typeof DirectOneDevClient>,
			undefined,
			[{ title: "a", project: "nope/nope" }],
			async () => {
				throw translated;
			}
		);
		expect(batch.failed).toBe(1);
		expect(batch.results[0].error).toBe(translated.message);
		expect(batch.results[0].error?.split("原始错误").length - 1).toBe(1);
	});

	it("translates plain Errors once in createIssuesBatch (control)", async () => {
		const batch = await createIssuesBatch(
			{} as InstanceType<typeof DirectOneDevClient>,
			undefined,
			[{ title: "a", project: "x/y" }],
			async () => {
				throw new Error("HTTP 400: project x/y already exists");
			}
		);
		expect(batch.failed).toBe(1);
		const err = batch.results[0].error ?? "";
		expect(err).toContain("已存在同名");
		expect(err.split("原始错误").length - 1).toBe(1);
	});

	it("addCommentsBatch does not nest an auth failure translated by the single op", async () => {
		// server rejects EVERYTHING with 401 -> addComment wraps into a
		// translated "认证失败：…" OneDevError; batch must reuse it verbatim.
		const server = http.createServer((_req, res) => {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("mock not ready");
			const cli = await startBusinessClient({ server: `http://127.0.0.1:${address.port}` });
			const batch = await addCommentsBatch(cli, [{ ref: "p/q#1", content: "hi" }]);
			expect(batch.failed).toBe(1);
			const msg = batch.results[0].error ?? "";
			expect(msg).toContain("认证失败");
			expect(msg.split("认证失败").length - 1).toBe(1);
			expect(msg.split("原始错误").length - 1).toBe(1);
		} finally {
			await stopServer(server);
		}
	});
});
