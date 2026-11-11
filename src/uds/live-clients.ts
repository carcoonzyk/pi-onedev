/**
 * 进程级「在册客户端」登记处（pi-onedev#180）。
 *
 * ---------------------------------------------------------------------------
 * 为什么需要它
 * ---------------------------------------------------------------------------
 * 客户端是**每次工具调用**新建的（`makeClient()` 的唯一入口在 client-factory），而业务四工具
 * 从不关闭它们 ⇒ 每次调用漏一条 UDS 连接：脚本模式下宿主事件循环被吊死（`pi -p` 永不退出），
 * 交互模式下 daemon 的"无客户端才闲置退出"（决议 #166 §4）永远不成立。
 *
 * 修法分两条腿，缺一不可：
 *  1. `uds/connection.ts`：空闲 socket 一律 `unref()`、**在途请求**才 `ref()` ⇒ 光"用完"
 *     不再吊住事件循环（判据：真实子进程的退出码，见 `test/guards/client-exit.guard.test.ts`）；
 *  2. 本文件：宿主在 **agent 收尾**（`agent_settled`）与**会话关闭**（`session_shutdown`）时
 *     把本轮建过的客户端统一 `close()` ⇒ `close()` 真的可达，连接与 fd 不再累积。
 *
 * 纪律：
 *  - `closeAllLiveClients()` 先**摘再关**（快照 + 清空），于是 close() 内部的 release 不会
 *    重入，也不会出现"同一条连接被销毁两次"；
 *  - 单个客户端 close() 失败不阻断其余（收尾必须尽力而为），失败**计数返回**，不静默吞掉；
 *  - 空注册表 ⇒ 真实的零（幂等），不是"没测到"。
 */

/** 收尾时需要的能力（结构类型：注册表不依赖具体客户端，测试可注入替身）。 */
export interface CloseableClient {
	close(): void;
}

const live = new Set<CloseableClient>();

/** 登记一个新造的客户端（唯一调用方：client-factory）。重复登记是幂等的。 */
export function registerLiveClient(client: CloseableClient): void {
	live.add(client);
}

/** 摘掉一个客户端（close() 自己调用：已关闭的对象不该再被收尾扫到）。未登记 ⇒ false。 */
export function releaseLiveClient(client: CloseableClient): boolean {
	return live.delete(client);
}

/** 当前在册数量（观测位；只读、幂等）。 */
export function liveClientCount(): number {
	return live.size;
}

export interface CloseAllReport {
	closed: number;
	failed: number;
}

/** 关闭所有在册客户端（宿主收尾钩子的唯一入口）。幂等：没有在册客户端时是真实的零。 */
export function closeAllLiveClients(): CloseAllReport {
	const snapshot = [...live];
	// 先摘再关：close() 内部会 releaseLiveClient(this)，先清空可保证"每条只关一次"。
	live.clear();
	let closed = 0;
	let failed = 0;
	for (const client of snapshot) {
		try {
			client.close();
			closed += 1;
		} catch {
			failed += 1;
		}
	}
	return { closed, failed };
}
