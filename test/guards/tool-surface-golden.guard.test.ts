/**
 * 守卫：9 个 `onedev_*` 工具的**注册面 golden 全等**（pi-onedev#54 现代化收敛；
 * pi-onedev#46 F3 补上「execute 实现体调包」这条零守卫面；pi-onedev#214 act 五面拆出）。
 *
 * 契约（注册序 = `tool-surface-map.ts` 的叶序）：
 *   - onedev_issue    (工单中枢，10 槽)
 *   - onedev_comment  (留痕中枢，4 槽)
 *   - onedev_frontier (前沿探针，1 槽；原 onedev_ready 硬改名)
 *   - onedev_pull     (PR，1 槽)
 *   - onedev_build    (构建 + 日志，1 槽)
 *   - onedev_plan     (迭代/项目/工时/审计，4 槽)
 *   - onedev_meta     (context/schema，2 槽)
 *   - onedev_attach   (附件，1 槽)
 *
 * ## execute 实现体指纹（pi-onedev#46 F3）
 * 旧快照只采 `executeArity`，于是「把 A 的实现体换给 B」（形参个数不变）**零守卫**：
 * N3b 实测 gate=0、biome-clean、oracle 判 IDENTICAL。现每条多一个 `executeDigest`
 * （实现体源码去注释 + 空白归一后的 sha256，口径见 `../support/tool-surface-snapshot.ts` 头注）：
 *   - 正向：4 个工具的指纹**两两不同**（否则互换不会产生差异）；
 *   - 反证：互换两项 ⇒ 差异必须点名 `tools[i].executeDigest`；
 *   - 采集器级：同 arity 不同实现 ⇒ 指纹不同，仅空白/注释差异 ⇒ 指纹相同（证明钉的是
 *     **实现体**，不是排版，也不是文本包含）。
 *
 * ## golden 刷新（唯一合法入口：`npm run gen:golden`）
 * 改完 `src/tools/*` 的注册面后重锚 golden，**只能**跑生成器（pi-onedev#111）：
 * ```sh
 * npm run gen:golden
 * ```
 * 生成器在 Vite 的 SSR 变换里采集（与守卫同一条管线，指纹口径见 support 模块头注），
 * 自带脏树/过期 dist 前置拒绝，且**不**被 `gate.sh` 任何腿调用。
 * **禁止手工编辑 golden**：手工重锚错了不会报错，它会把基线挪到错误值，然后本守卫
 * 对着错误基线永远绿（`#111` 立项理由）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
	snapshotProblems,
} from "../support/tool-surface-snapshot.js";

/** 注册序（数组下标即契约，顺序 = `tool-surface-map.ts` 的叶序）。 */
const IDX = {
	issue: 0,
	comment: 1,
	frontier: 2,
	pull: 3,
	build: 4,
	plan: 5,
	meta: 6,
	attach: 7,
} as const;

const goldenPath = new URL("../support/tool-surface-golden.json", import.meta.url);
const golden = parseGoldenSnapshot(
	readFileSync(goldenPath, "utf8"),
	"test/support/tool-surface-golden.json"
);
const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);

/**
 * 声明的再生成入口已**移出守卫**（pi-onedev#111）：守卫里曾经有一条
 * `PI_UPDATE_TOOL_SURFACE_GOLDEN=1` 的写盘钩子，那等于给守卫留了一条"自动改基线"的旁路——
 * 任何一次带着该环境变量的运行都会静默重锚。现在唯一写入口是
 * `npm run gen:golden`（`scripts/gen-tool-surface-golden.mjs`，脏树拒绝 + 不经门禁），
 * 本文件只读不写。
 */

/** 夹具：深拷贝一份快照再施加一处变异（不碰真实注册面）。 */
function mutated(mutate: (s: ToolSurfaceSnapshot) => void): ToolSurfaceSnapshot {
	const clone = structuredClone(golden);
	mutate(clone);
	return clone;
}

/** 差异必须非空，且至少有一条落在期望路径上（证明抓到的是**那一处**）。 */
function expectCaught(snapshot: ToolSurfaceSnapshot, pathPrefix: string) {
	const diff = diffToolSurfaceSnapshot(snapshot, golden);
	expect(diff.length, `变异未被捕获：${pathPrefix}`).toBeGreaterThan(0);
	expect(
		diff.some((d) => d.startsWith(pathPrefix)),
		`差异未落在 ${pathPrefix}（实际：${JSON.stringify(diff)}）`
	).toBe(true);
}

/**
 * 合成一个只含指定 execute 实现体的入口模块，交给**真采集器**去收。
 * 用 data: URL 而不是临时文件：没有磁盘残留，且不同源码 ⇒ 不同 URL ⇒ 不同模块实例。
 */
async function collectBodies(bodies: string[]): Promise<ToolSurfaceSnapshot> {
	const tools = bodies.map((body, i) =>
		[
			"\tapi.registerTool({",
			`\t\tname: "probe_${i}",`,
			`\t\tlabel: "Probe ${i}",`,
			`\t\tdescription: "probe ${i}",`,
			`\t\tpromptSnippet: "probe ${i}",`,
			'\t\tparameters: { type: "object", properties: { a: { type: "string" } } },',
			`\t\texecute: async (_id, params) => { ${body} },`,
			"\t});",
		].join("\n")
	);
	const src = ["export default function register(api) {", ...tools, "}", ""].join("\n");
	const url = `data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`;
	return collectToolSurface(url);
}

describe("guard: 工具注册面 golden 全等（pi-onedev#54）", () => {
	it("注册面与 golden 逐字段全等（含注册顺序，禁止 sort）", () => {
		expect(diffToolSurfaceSnapshot(actual, golden)).toEqual([]);
	});

	it("实际快照与 golden 各自合法：非空 + parameters 非空壳（防空集恒真 / 防 JSON 归一掏空）", () => {
		expect(snapshotProblems(actual)).toEqual([]);
		expect(snapshotProblems(golden)).toEqual([]);
		// 数量取真相源（不硬编码 4 / 5）：新工具合入时由 census 自适应，而不是先改测试。
		expect(actual.tools).toHaveLength(EXPECTED_ONEDEV_TOOLS.length);
		expect(golden.tools).toHaveLength(EXPECTED_ONEDEV_TOOLS.length);
	});

	it("golden 的 name 序列 == tool-surface.ts 真相源（单改 golden 蒙混不过）", () => {
		expect(golden.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
		expect(actual.tools.map((t) => t.name)).toEqual([...EXPECTED_ONEDEV_TOOLS]);
	});

	it("🔴 反证 · M2 篡改 label 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.issue].label = "OneDev Issue Modified";
			}),
			`tools[${IDX.issue}].label`
		);
	});

	it("🔴 反证 · M4 篡改 description 文案必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.comment].description = "totally different description";
			}),
			`tools[${IDX.comment}].description`
		);
	});

	it("🔴 反证 · M5 篡改 promptSnippet 必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.frontier].promptSnippet = "totally different snippet";
			}),
			`tools[${IDX.frontier}].promptSnippet`
		);
	});

	it("🔴 反证 · M6 调换注册顺序（frontier ↔ plan）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.frontier];
				s.tools[IDX.frontier] = s.tools[IDX.plan];
				s.tools[IDX.plan] = a;
			}),
			`tools[${IDX.frontier}].name`
		);
	});

	// 🔴 pi-onedev#175：真实 arity 自本轮起是 **3**（execute(_id, params, signal)）。变异体必须
	// 跳到 4 —— 仍拿 3 当变异会与真实值相同，这条反证就退化成 no-op（假绿）。
	it("🔴 反证 · M11 execute 加第四个形参必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.plan].executeArity = 4;
			}),
			`tools[${IDX.plan}].executeArity`
		);
	});

	it("execute 实现体指纹：9 个工具两两不同（否则互换实现体不会产生差异）", () => {
		const digests = actual.tools.map((t) => t.executeDigest);
		expect(new Set(digests).size, `实现体指纹有重复：${JSON.stringify(digests)}`).toBe(
			digests.length
		);
	});

	it("🔴 反证 · M12 execute 实现体调包（issue ↔ frontier）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.issue].executeDigest;
				s.tools[IDX.issue].executeDigest = s.tools[IDX.frontier].executeDigest;
				s.tools[IDX.frontier].executeDigest = a;
			}),
			`tools[${IDX.issue}].executeDigest`
		);
	});

	it("🔴 反证 · M12b 实现体任意一条语句被改（不只是调包）也必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.comment].executeDigest = "0".repeat(64);
			}),
			`tools[${IDX.comment}].executeDigest`
		);
	});

	it("采集器级：指纹跟的是**实现体**——调包可观测、改语句必变、仅空白/注释不变", async () => {
		const A = "return JSON.stringify(params.a);";
		const B = "return String(params.a);";
		// 同 arity、仅排版/注释差异 ⇒ 归一后同一指纹（否则改个注释就假红）。
		const AFormatted = " // 注释\n\t\t\treturn   JSON.stringify( params.a ); /* 块注释 */";
		const base = await collectBodies([A, B]);
		const formatted = await collectBodies([AFormatted, B]);
		expect(formatted.tools[0].executeArity).toBe(base.tools[0].executeArity);
		expect(formatted.tools[0].executeDigest, "仅空白/注释差异不该改变指纹").toBe(
			base.tools[0].executeDigest
		);
		// 不同语句 ⇒ 不同指纹（钉的是实现体，不是"有个函数"）。
		expect(base.tools[0].executeDigest).not.toBe(base.tools[1].executeDigest);
		// 调包：两个实现体互换 ⇒ 指纹跟着互换（这就是 N3b 的缺陷态）。
		const swapped = await collectBodies([B, A]);
		expect(swapped.tools[0].executeDigest).toBe(base.tools[1].executeDigest);
		expect(swapped.tools[1].executeDigest).toBe(base.tools[0].executeDigest);
	});

	it("🔴 反证 · M3b 只改 schema 内部 description（键数不变）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const limit = s.tools[IDX.plan].parameters.properties as Record<string, unknown>;
				(limit.limit as Record<string, unknown>).description = "MAX HITS RENAMED";
			}),
			`tools[${IDX.plan}].parameters.properties.limit.description`
		);
	});

	it("🔴 反证 · M3c 注入一个全新可选参数必须判红", () => {
		expectCaught(
			mutated((s) => {
				const props = s.tools[IDX.issue].parameters.properties as Record<string, unknown>;
				props.injectedBypass = { type: "boolean", description: "injected" };
			}),
			`tools[${IDX.issue}].parameters.properties.injectedBypass`
		);
	});

	it("🔴 反证 · 空快照（工具全被摘掉）必须判红而不是 [] === [] 恒绿", () => {
		expect(snapshotProblems({ tools: [] }).length).toBeGreaterThan(0);
		expect(diffToolSurfaceSnapshot({ tools: [] }, golden).length).toBeGreaterThan(0);
	});
});
