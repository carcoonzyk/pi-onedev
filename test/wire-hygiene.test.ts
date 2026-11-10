/**
 * vNext B: client-side WIRE_HYGIENE corruption guard.
 *
 * Scalar endpoints (POST /issues/{id}/title|/description) store string bodies
 * VERBATIM — the wf-G1 incident double-encoded them into quoted `\n`-escaped
 * literals. Text-hygiene fixes the common escape forms upstream; a string body
 * that STILL opens with a quote AND carries a literal `\n` downstream of it is
 * re-corrupted wire input and must be refused CLIENT-side with code
 * WIRE_HYGIENE before it can reach the server. Normal markdown passes as-is.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectOneDevClient, OneDevError } from "../src/client.js";
import type { ResolvedAccount } from "../src/types.js";

// pi-lens-ignore: ast-grep:hardcoded-url
const account: ResolvedAccount = {
	name: "test",
	server: "https://onedev.example.test",
	// 假凭证：低熵占位符（gitleaks generic-api-key 不误报；pi-onedev#172 轮 4 / W-6）。
	token: "test-token",
};

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal("fetch", fetchMock);

function okResponse(body: string) {
	return { ok: true, status: 200, text: async () => body };
}

afterEach(() => {
	fetchMock.mockReset();
});

describe("WIRE_HYGIENE guard (vNext B)", () => {
	it("refuses a quote-led body carrying literal \\n BEFORE the wire, coded WIRE_HYGIENE", async () => {
		const cli = new DirectOneDevClient(account);
		const corrupted = '"{\\n  \\"a\\": 1}\\n"'; // starts with " AND carries literal \n
		let caught: unknown;
		try {
			await cli.post("/issues/1/description", corrupted);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(OneDevError);
		const err = caught as OneDevError;
		expect(err.code).toBe("WIRE_HYGIENE");
		expect(err.message).toContain("corrupted string body");
		expect(err.hint).toContain("二次 JSON 编码");
		expect(fetchMock).not.toHaveBeenCalled(); // refused client-side, never sent
	});

	it("leading whitespace does not smuggle the corrupted shape past the guard", async () => {
		const cli = new DirectOneDevClient(account);
		await expect(cli.post("/issues/1/description", '\t"{\\n}"')).rejects.toMatchObject({
			code: "WIRE_HYGIENE",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("lets a quoted-only string through when there is no literal \\n downstream", async () => {
		const cli = new DirectOneDevClient(account);
		const body = '"just a quoted scalar"';
		fetchMock.mockResolvedValueOnce(okResponse(""));
		await cli.post("/issues/1/description", body);
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(body); // verbatim, unmodified
	});

	it("lets literal \\n markdown through when the body does not open with a quote", async () => {
		const cli = new DirectOneDevClient(account);
		const body = "step one\\nstep two"; // literal backslash-n, no leading quote
		fetchMock.mockResolvedValueOnce(okResponse(""));
		await cli.post("/issues/1/title", body);
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(body);
	});

	it("normal multiline markdown passes verbatim (guard contrast case)", async () => {
		const cli = new DirectOneDevClient(account);
		const markdown = '## 标题\n\n- 引用 ">" 开头也行\n```ts\ncode\\nnot needed\n```\n';
		fetchMock.mockResolvedValueOnce(okResponse(""));
		await cli.post("/issues/2/description", markdown);
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(markdown);
	});

	it("object bodies are never intercepted, even with quote/\\n inside values", async () => {
		const cli = new DirectOneDevClient(account);
		const payload = { state: '"Closed"\\n', fields: {} };
		fetchMock.mockResolvedValueOnce(okResponse(""));
		await cli.post("/issues/10/state-transitions", payload);
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(JSON.stringify(payload));
	});
});
