/**
 * Regression tests for the wf-G1 scalar-body corruption incident.
 *
 * OneDev's scalar endpoints (POST /issues/{id}/title|/description) store the
 * request body VERBATIM. The client used to JSON.stringify every body, which
 * double-encoded string bodies into quoted `\n`-escaped literals — visible as
 * corrupted markdown on pi-inject#22 and the wayfinder map pi-onedev#24.
 *
 * Contract: string bodies go out raw; object bodies are JSON-encoded.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectOneDevClient } from "../src/client.js";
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

describe("request body encoding (wf-G1 regression)", () => {
	it("sends string bodies verbatim — no JSON quoting, no escaped newlines", async () => {
		const cli = new DirectOneDevClient(account);
		const markdown = "## Destination\n\n- 中文条目\n```ts\ncode\n```\n";
		fetchMock.mockResolvedValueOnce(okResponse(""));
		await cli.post("/issues/1/description", markdown);
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(markdown);
		expect(init.body).not.toContain('"##');
		expect(init.headers["content-type"]).toBe("application/json");
	});

	it("JSON-encodes object bodies (structured endpoints keep working)", async () => {
		const cli = new DirectOneDevClient(account);
		fetchMock.mockResolvedValueOnce(okResponse("42"));
		await cli.post("/issues", { projectId: 11, title: "t" });
		const [, init] = fetchMock.mock.calls[0];
		expect(init.body).toBe(JSON.stringify({ projectId: 11, title: "t" }));
	});
});
