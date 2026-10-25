/**
 * 正文写入的**来源/模式校验**（pi-onedev#92 ⇄ #42 的边界；从 `update.ts` 抽出）。
 *
 * 抽出的理由是这些校验共享一条**语义轴**："这次 update 到底从哪个来源写正文"。
 * 它们全部是**纯函数 + 零 HTTP**，必须在任何 REST 调用**之前**跑完 —— 否则就会出现
 * 工单 #42 记载的事故形态：先写半篇再报错，或者静默择一（调用方以为改成功了）。
 *
 * 三条静默陷阱：① 整篇 `description` 与锚点 `descriptionEdits` 并存（谁赢是歧义）；
 * ② `descriptionMode` 是整篇写入的开关，与锚点编辑并存同样无意义；③ `append` 而无新正文
 * 是"什么都不会发生"的请求。
 */

import { OneDevError } from "../client.js";

/**
 * #92 ⇄ #42 边界（互斥校验挂点）：`description`（整篇覆盖/追加）与
 * `descriptionEdits`（锚点外科编辑，另一个原语）**互斥**。
 *
 * 同传 ⇒ 立即 VALIDATION 报错（绝不静默择一，也绝不在发出写请求后再报错）；
 * `descriptionMode` 是整篇写入的模式开关，与锚点编辑同传同样是语义歧义 ⇒ 一并拒绝。
 * 校验发生在**任何 REST 调用之前**（正文逐字不变）。
 */
export function assertDescriptionSourcesExclusive(input: {
	description?: string;
	descriptionMode?: "replace" | "append";
	descriptionEdits?: unknown;
}): void {
	if (input.descriptionEdits === undefined) return;
	if (input.description !== undefined) {
		throw new OneDevError(
			"description 与 descriptionEdits 互斥：整篇覆盖/追加 与 锚点外科编辑 不能在同一次 update 中同时提供（未发出任何写请求）",
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: "二选一：整篇（replace/append）请只传 description；锚点编辑请只传 descriptionEdits",
			}
		);
	}
	if (input.descriptionMode !== undefined) {
		throw new OneDevError(
			"descriptionMode 与 descriptionEdits 互斥：descriptionMode 是整篇写入(replace/append)的模式开关，对锚点外科编辑无意义（未发出任何写请求）",
			undefined,
			true,
			{
				code: "VALIDATION",
				hint: "锚点编辑请只传 descriptionEdits（整篇改写才用 description + descriptionMode）",
			}
		);
	}
}

/**
 * `descriptionMode=append` 必须带着新正文 —— 只 append 而无 `description` 是一个
 * **什么都不会发生**的请求；静默放过会让调用方误以为追加成功。故响亮报错
 * （VALIDATION），且校验发生在任何 REST 调用**之前**（正文逐字不变）。
 */
export function assertDescriptionModeSatisfiable(input: {
	description?: string;
	descriptionMode?: "replace" | "append";
}): void {
	if (input.descriptionMode !== "append" || input.description !== undefined) return;
	throw new OneDevError(
		"descriptionMode=append 需要同时提供 description：只 append 而无新正文没有任何可写入的内容（未发出任何写请求）",
		undefined,
		true,
		{
			code: "VALIDATION",
			hint: "要改标题请只传 title（不要带 descriptionMode）；要保留旧正文再追加请传 description + descriptionMode=append",
		}
	);
}
