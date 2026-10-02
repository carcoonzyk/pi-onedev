/**
 * 扩展 API 面探针（pi-onedev#43）—— **兼容门本身**。
 *
 * 本仓的 pi API 使用面极窄（`src/` 约 4.6k 行只碰了三样）：
 *   ① `ExtensionAPI` 类型（`import type`，仅用于 `register(api)` 签名）；
 *   ② `ExtensionAPI.registerTool` 成员（11 处调用）；
 *   ③ `typebox` 的 8 个 schema 构造器（`src/index.ts:14` 是**运行时** import）。
 * 本文件把这三样逐条喂给矩阵里的每个版本：任一条在该版被移除/改名/改签名，
 * 本文件即变红（层①）。
 *
 * 🔴 反向断言纪律：探针内**不得**用 `any` / `as unknown as` / `as never` 逃逸类型
 * 系统，否则矩阵恒绿。任何一处逃逸都是伪绿，视为探针失效。
 * 反向纪律由同目录 `negctl.ts`（必须恒红）与矩阵的 `negctl` 腿兜底。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * ①+②：默认导出签名 + registerTool 的完整参数字段集。
 *
 * 字段逐个对齐 `src/index.ts` 的真实写法（name / label / description /
 * promptSnippet / parameters / execute(_id, params)）：少一个字段说明该版
 * `ToolDefinition` 变了契约；多一个不存在的字段则直接 TS2353。
 */
export function probeRegisterTool(api: ExtensionAPI): void {
	api.registerTool({
		name: "onedev_probe",
		label: "OneDev Probe",
		description: "probe",
		promptSnippet: "probe",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("get")], {
				description: "probe action",
			}),
			project: Type.Optional(Type.String({ description: "project path" })),
			limit: Type.Optional(Type.Number()),
			exact: Type.Optional(Type.Boolean()),
			tags: Type.Optional(Type.Array(Type.String())),
		}),
		async execute(_id, params) {
			const n: number = params.limit ?? 0;
			const b: boolean = params.exact ?? false;
			const tags: string[] | undefined = params.tags;
			const kind: "list" | "get" = params.action;
			return {
				content: [{ type: "text" as const, text: `${kind}:${n}:${b}:${tags ?? []}` }],
				details: undefined,
			};
		},
	});
}

/** ①：默认导出必须是 `(api: ExtensionAPI) => void`（不是 Promise、不是别的签名）。 */
export function probeDefaultExport(
	mod: { default(api: ExtensionAPI): void },
	api: ExtensionAPI
): void {
	mod.default(api);
}
