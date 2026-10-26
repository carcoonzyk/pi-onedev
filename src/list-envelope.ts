/**
 * 列表类响应的**完整性契约**单一真相（pi-onedev#112）。
 *
 * ---------------------------------------------------------------------------
 * 病史：同一个语义，三种做法
 * ---------------------------------------------------------------------------
 *   - `onedev_comment list`  （`#83`）：`{totalCount, returned, truncated, nextOffset}` ✅
 *   - `issue get_sub_issues` （`#90`）：`{returned, truncated, maxNodes, ...}`（节点预算型）
 *   - `onedev_issue list`           ：字段名叫 `total`，值却是**返回条数**，冒充"一共有几条" ❌
 *   - `onedev_act` 的 pulls / builds / iterations：**零**完整性告知 ❌
 *
 * 后果不是"输出不整齐"，而是**诱导旁路**：本轮已被这个坑骗过两次（把 `count=50` 的满页当成
 * 服务端截断；把两组各 50 条当成"完美互补"）。地图终点判据是"agent 不必想旁路"，所以
 * "这是不是全集"必须由**响应自己**回答，而不是让调用方去猜。
 *
 * ---------------------------------------------------------------------------
 * 契约（所有**分页列表**响应共用同一组字段，逐 key 相等）
 * ---------------------------------------------------------------------------
 *   returned    本次实际返回条数
 *   truncated   本次返回**未证明**覆盖全集（判据见下）
 *   nextOffset  续读起点；`null` ⇔ 已无更多（`truncated:false`）
 *   totalCount  **仅当廉价可知**时出现（至今只有"服务端返全量数组"的两处：评论窗口、
 *               工单所属迭代）。拿不到就**省略**，绝不拿返回条数冒充。
 *
 * `total` **不再是本契约的字段**。它现在只保留在**批处理聚合**里（`{total, succeeded, failed,
 * results}`），那里的 `total` 是"输入条数"，是**真的总数**——两者不要混同。
 *
 * ## `truncated` 的三条判据（按可信度优先，**必须显式选一条**）
 * 调用方必须用联合类型显式声明"我凭什么知道"，不许留空默认（留空默认就是静默撒谎）：
 *   ① `{totalCount}`  —— 廉价可知总数 ⇒ 精确判据：`start + returned < totalCount`；
 *   ② `{exhausted}`   —— 分页器已观察到短页/空页 ⇒ 取尽 ⇒ `truncated = !exhausted`；
 *   ③ `{window}`      —— 只有单次窗口（offset 单页窗口）⇒ 保守判据：`returned >= window`。
 *      保守是什么意思：**满窗口一律 `truncated:true`**（"没证明是全集"），因为猜"刚好取完"
 *      猜错就是静默少给；续读到空页自然收敛为 `false` + `nextOffset:null`。
 */
/** 完整性三件套（所有列表类响应的**精确** key 集合，见文件头）。 */
export interface ListCompleteness {
	/** 本次实际返回条数。 */
	returned: number;
	/** 本次返回**未证明**覆盖全集。 */
	truncated: boolean;
	/** 续读起点；`null` ⇔ 已无更多。 */
	nextOffset: number | null;
}

/** 三条互斥的"我凭什么知道完整性"声明（缺一条都编译不过，见文件头）。 */
export type ListCompletenessInput =
	| { start: number; returned: number; totalCount: number }
	| { start: number; returned: number; exhausted: boolean }
	| { start: number; returned: number; window: number };

/**
 * 完整性投影的唯一计算点。**所有**列表类响应都必须经过它——
 * 不许任何调用点自己拼 `truncated`（那就是"各写一套"的复发口）。
 */
export function listCompleteness(input: ListCompletenessInput): ListCompleteness {
	let truncated: boolean;
	if ("totalCount" in input) {
		truncated = input.start + input.returned < input.totalCount;
	} else if ("exhausted" in input) {
		truncated = !input.exhausted;
	} else {
		truncated = input.window > 0 && input.returned >= input.window;
	}
	return {
		returned: input.returned,
		truncated,
		nextOffset: truncated ? input.start + input.returned : null,
	};
}
