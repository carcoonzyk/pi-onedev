/**
 * Fake-client integration: createIssue must sanitize BEFORE the REST call —
 * the stored description contains REAL newlines and the result carries the
 * hygiene notice. Runs against built dist/.
 */
import { describe, expect, it } from "vitest";

type Client = InstanceType<typeof import("../dist/client.js")["DirectOneDevClient"]>;

const { createIssue } = await import(new URL("../dist/issues.js", import.meta.url).pathname);

function makeCapturingCli(): { cli: Client; posts: { path: string; body: unknown }[] } {
	const posts: { path: string; body: unknown }[] = [];
	return {
		cli: {
			async post(path: string, body: unknown): Promise<number> {
				posts.push({ path, body });
				return 555;
			},
		} as unknown as Client,
		posts,
	};
}

describe("createIssue text-hygiene mounting", () => {
	it("stores REAL newlines in title/description and carries the notice", async () => {
		const { cli, posts } = makeCapturingCli();
		const r = await createIssue(cli, {
			projectId: 7,
			title: "修复\\n换行",
			description: "line1\\nline2",
		});

		expect(posts).toHaveLength(1);
		const body = posts[0].body as { projectId: number; title: string; description: string };
		expect(body.projectId).toBe(7);
		// stored text contains a REAL newline, not a literal backslash-n
		expect(body.title).toBe("修复\n换行");
		expect(body.description).toBe("line1\nline2");
		expect(body.description.includes("\\n")).toBe(false);

		// result carries the human-readable hygiene notice
		expect(r.id).toBe(555);
		expect(r.hygiene).toBeDefined();
		expect(r.hygiene?.length).toBeGreaterThan(0);
		expect(r.hygiene?.join(" ")).toContain("自动修复");
	});

	it("clean input passes through with no hygiene notices", async () => {
		const { cli, posts } = makeCapturingCli();
		const r = await createIssue(cli, {
			projectId: 7,
			title: "干净的标题",
			description: "正常的多行\n描述", // real newline already
		});
		const body = posts[0].body as { title: string; description: string };
		expect(body.title).toBe("干净的标题");
		expect(body.description).toBe("正常的多行\n描述");
		expect(r.hygiene).toBeUndefined();
	});
});
