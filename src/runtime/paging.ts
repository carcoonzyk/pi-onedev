/**
 * 共享分页循环（pi-onedev#172）：Direct 与 UDS **共用**这一份实现。
 *
 * 抽出的理由：分页的终止判据（短页/空页 = 已取尽）是业务断言级别的语义，复制第二份
 * 就等于让 Direct 与 UDS 各自演化，"同构"就变成两套实现各自看起来都对。
 * UDS 客户端只负责"取一页"，循环在这里。
 *
 * 判据逐字沿用 pi-onedev#171 的 Direct 实现（含 #112 的反向约束）：
 *  - 空页 / 非数组 ⇒ 已取尽；
 *  - `batch.length < count` ⇒ **最后一页不满** ⇒ 服务端没有更多了（正确终止判据，不是截断缺陷）；
 *  - 服务端多给（batch > count）⇒ 由调用方的 limit 切片兜住，不无限增长。
 */
import { listCompleteness } from "../list-envelope.js";
// 🔴 取消费的**唯一构造点**在 wire 层（`protocol/errors.cancelledError`）：CANCELLED 的
// code/message/phase 属于协议面唯一事实源（`PHASE_OF` / `envelopeCode` 都在那里）。runtime 层的
// `failure.ts` 只**分类**故障、不造错误对象；在这里另写一份构造逻辑就会让"取消费"分裂成两份。
import { cancelledError } from "../protocol/errors.js";
import type { PagedResult, ReadOptions } from "./contract.js";

/**
 * 服务端单页上限（OneDev `RestConstants.MAX_PAGE_SIZE` = 100）的**唯一事实源**。
 *
 * 🔴 pi-onedev#172 轮 2 / P2-4：轮 1 把这个常量搬进本文件（并自称唯一事实源），却让
 * `issues/query.ts` 里另有一个 `= 100` 字面量——同一个服务端上限两份常量，任何一处被改
 * 都不会有守卫发现（两个独立的 100 恰好相等，值断言看不出差别）。现在
 * `ONEDEV_MAX_PAGE_SIZE` 只是本常量的**别名**（`export const ONEDEV_MAX_PAGE_SIZE = PAGE_SIZE`），
 * 导入面不变，改名不再可能悄悄漂移。
 */
export const PAGE_SIZE = 100;

export type PagedFetch<T> = (offset: number, count: number) => Promise<T[]>;

/**
 * 页间中止点（pi-onedev#172 轮 3 / P2-1）。
 *
 * 为什么必须在这里检查，而不是“子请求自己会报错”：分页的取消有**两个**落点——
 *  - **页内**：正在飞的 fetch/RPC 被 abort（由每页请求自己携带 signal 负责）；
 *  - **页间**：上一页刚返回、下一页还没发出的那段空白（`.then` 链上的微任务边界、
 *    调用方在响应回调里取消、事件循环上一拍取消）。这一段没有“在途请求”可以报错，
 *    所以没有这里的检查，`abort` 就会被完全吞掉：第 2..N 页照发（长读最多多打 2 次上游）。
 * 判据只用 `signal.aborted`（不读错误对象、不猜文案）。
 */
function ensureNotCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) throw cancelledError();
}

export interface PagingOptions extends ReadOptions {
	/** 起始 offset（调用方 query.offset 的原值；用于完整性投影）。 */
	start?: number;
	/** 总条数上限；省略 = 取尽。 */
	limit?: number;
	/** 单批条数（= OneDev 服务端上限常量，调用方显式传入）。 */
	pageSize: number;
}

export async function pagedThrough<T>(
	fetchPage: PagedFetch<T>,
	opts: PagingOptions
): Promise<PagedResult<T>> {
	const start = typeof opts.start === "number" ? opts.start : 0;
	const max = typeof opts.limit === "number" ? opts.limit : Number.POSITIVE_INFINITY;
	const out: T[] = [];
	let offset = start;
	let exhausted = false;
	// 循环外一次：`limit <= 0` 或调用时已取消都不应“安静返回空集合”。
	ensureNotCancelled(opts.signal);
	while (out.length < max) {
		// 🔴 每页发请求**之前**检查（决议 #168 §2：已排队未发的请求不得再发）。
		ensureNotCancelled(opts.signal);
		const count = Math.min(opts.pageSize, max - out.length);
		const batch = await fetchPage(offset, count);
		if (!Array.isArray(batch) || batch.length === 0) {
			exhausted = true;
			break;
		}
		out.push(...batch);
		offset += batch.length;
		if (batch.length < count) {
			exhausted = true;
			break;
		}
	}
	const items = out.length > max ? out.slice(0, max) : out;
	return {
		items,
		exhausted,
		completeness: listCompleteness({ start, returned: items.length, exhausted }),
	};
}
