/**
 * `/users/me` 的 single-flight 订阅器（pi-onedev#174；决议 #168 §1）。
 *
 * ---------------------------------------------------------------------------
 * 三条语义（每条都有对应用例）
 * ---------------------------------------------------------------------------
 * 1. **合并**：同一次在飞的上游身份请求，N 个订阅者共享（上游 1 次、vault 0 次额外）。
 * 2. **失败不缓存**：共享 promise reject ⇒ 立即摘掉 in-flight 记录，下一个 `call` 重新打上游；
 *    所有**当时在场**的订阅者拿到同一个错误实例（不是 N 份措辞接近的副本）。
 * 3. **取消只退订**：单个订阅者 abort 只让它自己 reject；只有当订阅者归零、且共享上游尚未
 *    结束时，才 abort 共享 AbortController（"最后一个订阅者离开才可取消共享上游"）。
 *
 * 🔴 本模块不认识 OneDevError 也不认识 HTTP：取消错误由 `onAbort` 注入（客户端用它构造带
 * 结构化病因 CANCELLED 的错误）。这样它可以在纯单测里被逐条驱动。
 */
export interface SingleFlight<T> {
	call(signal?: AbortSignal): Promise<T>;
	/** 当前是否有一次在飞（doctor / 诊断用；不参与判定）。 */
	inFlight(): boolean;
}

export interface SingleFlightOptions {
	/** 订阅者取消时抛什么（缺省一个 name=AbortError 的 Error）。 */
	onAbort?: (reason: unknown) => Error;
}

interface Entry<T> {
	promise: Promise<T>;
	controller: AbortController;
	subscribers: number;
	settled: boolean;
}

function abortFallback(reason: unknown): Error {
	if (reason instanceof Error) return reason;
	const err = new Error("This operation was aborted");
	err.name = "AbortError";
	return err;
}

export function createSingleFlight<T>(
	run: (signal: AbortSignal) => Promise<T>,
	opts: SingleFlightOptions = {}
): SingleFlight<T> {
	let current: Entry<T> | null = null;
	const aborted = (reason: unknown): Error => opts.onAbort?.(reason) ?? abortFallback(reason);

	const join = (entry: Entry<T>, signal?: AbortSignal): Promise<T> => {
		// 🔴 订阅计数必须在这里 +1（病史：漏了这一行时"最后一个订阅者"永远不为 0，
		// 共享上游从不被取消——而所有"合并"用例仍然全绿，因为合并与取消是两条路）。
		entry.subscribers += 1;
		return new Promise<T>((resolve, reject) => {
			let done = false;
			const settle = (): boolean => {
				if (done) return false;
				done = true;
				if (signal !== undefined) signal.removeEventListener("abort", onAbort);
				entry.subscribers -= 1;
				return true;
			};
			const onAbort = (): void => {
				if (!settle()) return;
				// 最后一个订阅者离开 ⇒ 取消共享上游（还在飞的话）。
				// 精确 === 0：计数永不应当为负（increment 在 join 入口）。用 <= 0 会掩盖
				// "漏了 increment"这一类缺陷——那时共享上游照样被取消，但**多订阅者**场景
				// 会被误取消（另一个订阅者拿到 CANCELLED 而不是身份）。
				if (entry.subscribers === 0 && !entry.settled) entry.controller.abort(signal?.reason);
				reject(aborted(signal?.reason));
			};
			if (signal !== undefined) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			entry.promise.then(
				(value) => {
					if (settle()) resolve(value);
				},
				(error: unknown) => {
					if (settle()) reject(error);
				}
			);
		});
	};

	return {
		call(signal?: AbortSignal): Promise<T> {
			if (signal?.aborted === true) return Promise.reject(aborted(signal.reason));
			if (current !== null) return join(current, signal);
			const controller = new AbortController();
			const entry: Entry<T> = {
				controller,
				subscribers: 0,
				settled: false,
				promise: Promise.resolve(undefined as T),
			};
			entry.promise = run(controller.signal);
			current = entry;
			// 结束即摘记录（成功 ⇒ 由调用方写同代缓存；失败 ⇒ 不缓存，下一次重新打）。
			const clear = (): void => {
				entry.settled = true;
				if (current === entry) current = null;
			};
			entry.promise.then(clear, clear);
			return join(entry, signal);
		},
		inFlight(): boolean {
			return current !== null;
		},
	};
}
