/**
 * 工具参数的**横切 schema 工厂**（pi-onedev#45 从 929 行的 `src/index.ts` 拆出）。
 *
 * 本模块是 typebox 的**唯一运行时 import 点**：11 个工具的参数描述文本在此集中，
 * 拼装后的 `parameters` 才有稳定的 schema 形状。改动这里的 description 会同时
 * 改多个工具的参数文档——这是刻意的（文案一致性），不是重复。
 *
 * 约定源：`docs/agents/onedev.md` §约定——新工具遵循单参
 * `registerTool({name,label,description,promptSnippet?,parameters,execute})`。
 */

import { Type } from "typebox";

/** Ported conventions from pi-gitea-rust: 枚举动作面用 Literal union，不用裸 string。 */
export function StringEnum(values: readonly string[], options?: { description?: string }) {
	return Type.Union(
		values.map((v) => Type.Literal(v)),
		options?.description ? { description: options.description } : undefined
	);
}

export const accountParam = () =>
	Type.Optional(
		Type.String({
			description:
				"Account name from ~/.config/pi-onedev/config.json. Omit to use defaultAccount (PI_ONEDEV_TOKEN env overrides both).",
		})
	);

/** #11: default-project scope so bare refs ("#12"/"12") resolve instead of failing. */
export const projectScopeParam = () =>
	Type.Optional(
		Type.String({
			description:
				'Default project scope (flat projectPath). REQUIRED for bare refs ("#12" or "12") — without it they cannot be located; omit when every ref is the complete "projectPath#number" form.',
		})
	);

export const verboseParam = (options?: { description?: string }) =>
	Type.Optional(
		Type.Boolean({
			description:
				options?.description ?? "Include full wire fields instead of the trimmed brief view.",
			default: false,
		})
	);
