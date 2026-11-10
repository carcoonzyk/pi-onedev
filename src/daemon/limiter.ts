/**
 * 有界并发准入（pi-onedev#174；决议 #168 §3「默认 16 连接/64 活动请求，超额进入有界队列；
 * 超队列上限或等待预算返回 RUNTIME_BUSY，不无限堆积」）。
 *
 * 只做**计数与排队**，不认识错误类型也不认识 OneDev：拒绝原因是一个判别式的 `BusyReason`，
 * 由池翻成结构化错误（RUNTIME_BUSY / CANCELLED）。这样"为什么被拒"只有一个事实源。
 */
export interface LimiterOptions {
	maxActive: number;
	maxQueue: number;
	waitBudgetMs: number;
}

interface LimiterStats {
	active: number;
	waiting: number;
	maxWaiting: number;
	waitMsTotal: number;
	busyRejections: number;
}

export type BusyReason =
	| { kind: "queue-full"; waiting: number }
	| { kind: "wait-budget"; waitedMs: number }
	| { kind: "closed" }
	| { kind: "cancelled" };

interface Lease {
	/** 幂等归还配额（重复调用不重复加回）。 */
	release(): void;
}

export interface Limiter {
	acquire(signal?: AbortSignal): Promise<Lease>;
	stats(): LimiterStats;
	/** 关闭：拒绝所有排队者；已发出的租约仍可正常归还。 */
	close(): void;
}

interface Waiter {
	resolve(lease: Lease): void;
	reject(reason: BusyReason): void;
	enqueuedAt: number;
	timer: ReturnType<typeof setTimeout>;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
}

export function isBusyReason(value: unknown): value is BusyReason {
	return typeof value === "object" && value !== null && "kind" in value;
}

export function createLimiter(opts: LimiterOptions): Limiter {
	const queue: Waiter[] = [];
	const stats: LimiterStats = {
		active: 0,
		waiting: 0,
		maxWaiting: 0,
		waitMsTotal: 0,
		busyRejections: 0,
	};
	let closed = false;

	const release = (): void => {
		if (stats.active > 0) stats.active -= 1;
		pump();
	};

	const lease = (): Lease => {
		let released = false;
		return {
			release() {
				if (released) return;
				released = true;
				release();
			},
		};
	};

	const detach = (waiter: Waiter): void => {
		clearTimeout(waiter.timer);
		if (waiter.signal !== undefined && waiter.onAbort !== undefined)
			waiter.signal.removeEventListener("abort", waiter.onAbort);
		const index = queue.indexOf(waiter);
		if (index >= 0) queue.splice(index, 1);
		stats.waiting = queue.length;
	};

	const pump = (): void => {
		while (!closed && stats.active < opts.maxActive && queue.length > 0) {
			const waiter = queue.shift();
			if (waiter === undefined) break;
			detach(waiter);
			stats.waitMsTotal += Math.max(0, Date.now() - waiter.enqueuedAt);
			stats.active += 1;
			waiter.resolve(lease());
		}
	};

	return {
		acquire(signal?: AbortSignal): Promise<Lease> {
			if (closed) return Promise.reject({ kind: "closed" } satisfies BusyReason);
			if (signal?.aborted === true)
				return Promise.reject({ kind: "cancelled" } satisfies BusyReason);
			if (stats.active < opts.maxActive) {
				stats.active += 1;
				return Promise.resolve(lease());
			}
			if (queue.length >= opts.maxQueue) {
				stats.busyRejections += 1;
				return Promise.reject({
					kind: "queue-full",
					waiting: queue.length,
				} satisfies BusyReason);
			}
			return new Promise<Lease>((resolve, reject) => {
				const waiter: Waiter = {
					resolve,
					reject,
					enqueuedAt: Date.now(),
					timer: setTimeout(() => {
						detach(waiter);
						stats.busyRejections += 1;
						reject({
							kind: "wait-budget",
							waitedMs: Math.max(0, Date.now() - waiter.enqueuedAt),
						} satisfies BusyReason);
					}, opts.waitBudgetMs),
					signal,
					onAbort: undefined,
				};
				if (signal !== undefined) {
					waiter.onAbort = () => {
						detach(waiter);
						reject({ kind: "cancelled" } satisfies BusyReason);
					};
					signal.addEventListener("abort", waiter.onAbort, { once: true });
				}
				queue.push(waiter);
				stats.waiting = queue.length;
				if (queue.length > stats.maxWaiting) stats.maxWaiting = queue.length;
			});
		},
		stats(): LimiterStats {
			return { ...stats, waiting: queue.length };
		},
		close(): void {
			if (closed) return;
			closed = true;
			for (const waiter of queue.splice(0)) {
				detach(waiter);
				waiter.reject({ kind: "closed" } satisfies BusyReason);
			}
			stats.waiting = 0;
		},
	};
}
