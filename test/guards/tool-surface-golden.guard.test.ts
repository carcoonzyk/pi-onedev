/**
 * 守卫：4 个现代化 `onedev_*` 工具的**注册面 golden 全等**（pi-onedev#54 现代化收敛；
 * pi-onedev#46 F3 补上「execute 实现体调包」这条零守卫面）。
 *
 * 契约：
 *   - onedev_issue   (Tier-1 核心中枢)
 *   - onedev_comment (Tier-1 留痕中枢)
 *   - onedev_ready   (Tier-1 前沿探针)
 *   - onedev_act     (Tier-2 统一平台操作聚合)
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
 * ## golden 刷新（已声明的边界 N4b）
 * 改完 `src/tools/*` 的注册面后，**在 vitest 环境内**重生成（原因见 support 模块头注
 * 「口径边界」：Vite 的 SSR 转换会重写 import 绑定，裸 `node` 取到的源码文本不同）：
 * ```sh
 * PI_UPDATE_TOOL_SURFACE_GOLDEN=1 npx vitest run test/guards/tool-surface-golden.guard.test.ts
 * npx biome format --write test/support/tool-surface-golden.json
 * ```
 * 刷新本身不是缺陷（#45 已声明为边界）；缺陷是"改了注册面却没刷新"。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { EXPECTED_ONEDEV_TOOLS } from "../../dist/tool-surface.js";
import {
	type ToolSurfaceSnapshot,
	collectToolSurface,
	diffToolSurfaceSnapshot,
	parseGoldenSnapshot,
	snapshotProblems,
} from "../support/tool-surface-snapshot.js";

/** 注册序（数组下标即契约）：issue→comment→ready→act */
const IDX = {
	issue: 0,
	comment: 1,
	ready: 2,
	act: 3,
} as const;

const goldenPath = new URL("../support/tool-surface-golden.json", import.meta.url);
const golden = parseGoldenSnapshot(
	readFileSync(goldenPath, "utf8"),
	"test/support/tool-surface-golden.json"
);
const actual = await collectToolSurface(new URL("../../dist/index.js", import.meta.url).href);

/**
 * 声明的再生成入口（N4b 边界）：只在 `PI_UPDATE_TOOL_SURFACE_GOLDEN=1` 时写盘，
 * 其余时候**一条断言都不做**，所以它既不是"自愈"也不是"默认放行"。
 * 必须在 vitest 内跑 —— 指纹取值依赖加载环境（见文件头）。
 */
it.runIf(process.env.PI_UPDATE_TOOL_SURFACE_GOLDEN === "1")(
	"刷新 golden（仅 PI_UPDATE_TOOL_SURFACE_GOLDEN=1；写盘后需 biome format）",
	() => {
		writeFileSync(goldenPath, `${JSON.stringify(actual, null, "\t")}\n`);
		expect(actual.tools.length).toBeGreaterThan(0);
	}
);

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
		expect(actual.tools).toHaveLength(4);
		expect(golden.tools).toHaveLength(4);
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
				s.tools[IDX.ready].promptSnippet = "totally different snippet";
			}),
			`tools[${IDX.ready}].promptSnippet`
		);
	});

	it("🔴 反证 · M6 调换注册顺序（ready ↔ act）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.ready];
				s.tools[IDX.ready] = s.tools[IDX.act];
				s.tools[IDX.act] = a;
			}),
			`tools[${IDX.ready}].name`
		);
	});

	it("🔴 反证 · M11 execute 加第三个形参必须判红", () => {
		expectCaught(
			mutated((s) => {
				s.tools[IDX.act].executeArity = 3;
			}),
			`tools[${IDX.act}].executeArity`
		);
	});

	it("execute 实现体指纹：4 个工具两两不同（否则互换实现体不会产生差异）", () => {
		const digests = actual.tools.map((t) => t.executeDigest);
		expect(new Set(digests).size, `实现体指纹有重复：${JSON.stringify(digests)}`).toBe(
			digests.length
		);
	});

	it("🔴 反证 · M12 execute 实现体调包（issue ↔ ready）必须判红", () => {
		expectCaught(
			mutated((s) => {
				const a = s.tools[IDX.issue].executeDigest;
				s.tools[IDX.issue].executeDigest = s.tools[IDX.ready].executeDigest;
				s.tools[IDX.ready].executeDigest = a;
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
				const limit = s.tools[IDX.act].parameters.properties as Record<string, unknown>;
				(limit.limit as Record<string, unknown>).description = "MAX HITS RENAMED";
			}),
			`tools[${IDX.act}].parameters.properties.limit.description`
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
