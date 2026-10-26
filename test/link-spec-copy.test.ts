/**
 * Issue #16 — link-spec copy must match real stock OneDev semantics.
 *
 * Stock OneDev ships ONLY two link specs (server-core DefaultDataService.java
 * ~L762-778): id 1 = "Sub Issues" (opposite "Parent Issue", source = parent
 * side, multiple) and "Related" (symmetric, gets id 2). There is NO stock
 * "Blocks(3)" — the old copy pointed callers at a non-existent spec. specId>2
 * is an instance-customized spec; failures must point at
 * docs/agents/issue-tracker.md.
 * Runs against built dist/ (`npm run build` first).
 */
import { describe, expect, it } from "vitest";

const { customSpecHintText, translateError } = await import(
	new URL("../dist/errors.js", import.meta.url).pathname
);
const { addLink } = await import(new URL("../dist/links.js", import.meta.url).pathname);

describe("link-spec copy correctness (#16)", () => {
	it("1:N cardinality error no longer mentions the non-existent Blocks(3)", () => {
		const msg = translateError(new Error("Opposite side of link spec is not multiple"));
		expect(msg).toContain("Related(2)");
		expect(msg).not.toContain("Blocks(3)");
		expect(msg).toContain("实例自定义");
		expect(msg).toContain("docs/agents/issue-tracker.md");
	});

	it("customSpecHintText states real stock semantics", () => {
		const hint = customSpecHintText(5);
		expect(hint).toContain("specId 5");
		expect(hint).toContain("Sub Issues");
		expect(hint).toContain("Related");
		expect(hint).toContain("docs/agents/issue-tracker.md");
		expect(hint).not.toContain("Blocks");
	});
});

describe("addLink appends the custom-spec hint on specId>2 failures (#16)", () => {
	function fakeCli() {
		return {
			async get() {
				return { id: 1, number: 1, title: "a" };
			},
			async getPaged() {
				return [{ id: 1, number: 1, title: "a" }];
			},
			// #112：批路径经 getPagedResult（此处只需给完整性三件套，不参与本测试判据）。
			async getPagedResult() {
				const items = [{ id: 1, number: 1, title: "a" }];
				return {
					items,
					exhausted: true,
					completeness: { returned: items.length, truncated: false, nextOffset: null },
				};
			},
		};
	}

	it("specId=2 failure keeps stock copy without the custom-spec note", async () => {
		await expect(
			addLink(fakeCli() as never, { source: "p#1", target: "p#1", specId: 2 })
		).rejects.toThrow(/不能将工单链接到自身/);
		await expect(
			addLink(fakeCli() as never, { source: "p#1", target: "p#1", specId: 2 })
		).rejects.not.toThrow(/实例自定义/);
	});

	it("specId=3 failure carries the instance-customized-spec pointer", async () => {
		await expect(
			addLink(fakeCli() as never, { source: "p#1", target: "p#1", specId: 3 })
		).rejects.toThrow(/specId 3 不是 stock spec.*docs\/agents\/issue-tracker\.md/s);
	});
});
