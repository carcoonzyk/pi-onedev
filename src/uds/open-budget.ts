/**
 * 建链预算（pi-onedev#180 / r1 P1-2 + r2 P1-1）：一次"连接 + 握手"尝试的**唯一**收手装置。
 *
 * ---------------------------------------------------------------------------
 * 为什么单独成一个模块
 * ---------------------------------------------------------------------------
 * ① **判据要能落在机制上**：预算是纯对象（不碰 socket、不做 IO），于是"默认 10s 到点"、"解除
 *    之后永不开火"、"解除之后不再响应 abort"都能用假时钟逐毫秒钉住；塞在 `ProtocolConnection.open`
 *    里就只能靠整条子进程 / 真 socket 的耗时去间接观测（r2 的实际后果：删掉 finally 里的
 *    `clearTimeout` 之后 20 条用例里 19 条仍绿）。
 * ② **两种收手入口必须成对**：abort（调用方 close()）与预算到点，装上就要能一次解除干净 ——
 *    漏解除 abort 监听会让已收手的尝试继续响应 close()；漏解除计时器会让定时器钉在**已握手**
 *    的连接上，到点拿 CONNECT_TIMEOUT 打死一条健康连接（跨 10s 的在途请求被误判建链超时），
 *    并且把宿主事件循环多吊 10s（#180 的同型缺陷，只是有界）。
 *
 * 契约：`armOpenBudget()` 装上预算并返回**唯一**解除入口；解除幂等；解除前 `onAbort` 至多
 * 回灌一次（`once`），`onTimeout` 至多开火一次。
 */

/**
 * 建链 + 握手的默认预算（决策 #168 钉下的 connect 10s）。
 *
 * 量级依据：ensureDaemon 已在**建连之前**等到 socket 就绪（冷启动的等待由它负责），所以这条
 * 预算只需覆盖"一行 UDS 连接 + 一次 hello 往返"；10s 是**宽松上界**而不是期望值 —— 它存在的
 * 意义是**有界**（防永久挂），不是掐紧慢机器。🔴 这个数值是决策面，改动需要新的决议票。
 */
export const DEFAULT_OPEN_TIMEOUT_MS = 10_000;

export interface OpenBudgetOptions {
	/** 预算毫秒；缺省即 {@link DEFAULT_OPEN_TIMEOUT_MS}。 */
	timeoutMs?: number;
	/**
	 * 调用方的作废开关（`UdsOneDevClient.close()` 的 `attemptAbort`）。
	 *
	 * 🔴 已经为 aborted 的 signal **不会**在这里补一次回灌：调用方必须在装预算之前自己判
	 * （"一个字节都不发、也不留下 socket"是建链入口的语义，不是预算的）。
	 */
	signal?: AbortSignal;
	/** 预算到点（生效值一并交回，便于报文与观测对齐）。至多一次。 */
	onTimeout: (timeoutMs: number) => void;
	/** 建链途中被调用方作废。至多一次。 */
	onAbort: () => void;
}

/**
 * 装上预算，返回幂等的解除入口。
 *
 * 解除之后：计时器被清掉（不会再有 CONNECT_TIMEOUT）、abort 监听被摘掉（不会再有
 * DAEMON_DISCONNECTED 回灌）。握手成功与失败都必须解除 —— `open()` 的 `finally` 是唯一
 * 调用点。
 */
export function armOpenBudget(options: OpenBudgetOptions): () => void {
	const timeoutMs = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
	const signal = options.signal;
	let armed = true;
	const timer = setTimeout(() => {
		// 解除与开火可能在同一 tick 竞争（解除在最前，且只认第一次）。
		if (!armed) return;
		options.onTimeout(timeoutMs);
	}, timeoutMs);
	const onAbort = (): void => {
		options.onAbort();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	return () => {
		if (!armed) return;
		armed = false;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	};
}
