import type { User } from "../types.js";
/**
 * 调用级取消作用域（pi-onedev#175；决议 #168 §2「全链 AbortSignal」）。
 *
 * 病史：`RequestOptions.signal` / `ReadOptions.signal` 从 W1/W2 起就在契约里，但**业务模块**
 * （30+ 个 `cli.get/post/...` 调用点）没有形参往下传。W5 要求"工具 execute 的第三形参贯通到
 * cli.request"，若逐个业务函数加 signal 形参，就要改 30+ 个模块的公开面，且每漏一个就是一个
 * 静默的取消黑洞（编译不会报错）。所以取消作用域做成**客户端视图**：
 *
 *   - 工具：`makeClient(account, signal)` 直接返回带调用作用域的客户端；
 *   - Codemode：`withCallSignal(cli, signal)` 在导出函数内部包一层（不逃逸）。
 *
 * 视图只拦截**请求入口**（request/get/post/put/del/getPagedResult/getPaged/me），每个入口把
 * 作用域信号与调用自身信号合并后交给真正的实现 —— 于是 Direct 的 fetch 与 UDS 的 cancel 帧
 * 看到的是同一个 signal，而业务模块一行都不用改。
 *
 * 用 Proxy 而不是手写转发对象：`close()` / `dispose()` / `runtimeStatus()` 这类**契约之外**的
 * 生命周期成员必须原样可达（否则带 signal 的客户端会静默泄漏连接）；Proxy 保留原型与
 * `instanceof`，未拦截成员显式 `bind(target)`，`this` 永远是真实实现。
 */
import type {
	OneDevClientContract,
	PagedResult,
	Query,
	ReadOptions,
	RequestOptions,
} from "./contract.js";
import type { HttpMethod } from "./contract.js";

/** 作用域信号与调用自身信号合并（取消是"任一为 aborted 即 aborted"）。 */
function mergeSignals(inner: AbortSignal | undefined, scope: AbortSignal): AbortSignal {
	if (inner === undefined || inner === scope) return scope;
	if (scope.aborted) return scope;
	if (inner.aborted) return inner;
	return AbortSignal.any([inner, scope]);
}

export function withCallSignal(
	cli: OneDevClientContract,
	signal?: AbortSignal
): OneDevClientContract {
	if (signal === undefined) return cli;
	return new Proxy(cli, {
		get(target, prop, _receiver) {
			const value = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			switch (prop) {
				case "request":
					return (method: HttpMethod, path: string, opts: RequestOptions = {}) =>
						target.request(method, path, { ...opts, signal: mergeSignals(opts.signal, signal) });
				case "get":
					return <T>(path: string, query?: Query, options: ReadOptions = {}) =>
						target.get<T>(path, query, {
							...options,
							signal: mergeSignals(options.signal, signal),
						});
				case "post":
					return (path: string, body?: unknown, query?: Query) =>
						target.request("POST", path, {
							...(body === undefined ? {} : { body }),
							...(query === undefined ? {} : { query }),
							signal,
						});
				case "put":
					return (path: string, body?: unknown) =>
						target.request("PUT", path, {
							...(body === undefined ? {} : { body }),
							signal,
						});
				case "del":
					return (path: string) => target.request("DELETE", path, { signal });
				case "getPagedResult":
					return <T>(
						path: string,
						query: Query = {},
						limit?: number,
						options: ReadOptions = {}
					): Promise<PagedResult<T>> =>
						target.getPagedResult<T>(path, query, limit, {
							...options,
							signal: mergeSignals(options.signal, signal),
						});
				case "getPaged":
					return <T>(
						path: string,
						query: Query = {},
						limit?: number,
						options: ReadOptions = {}
					): Promise<T[]> =>
						target.getPaged<T>(path, query, limit, {
							...options,
							signal: mergeSignals(options.signal, signal),
						});
				case "me":
					return (inner?: AbortSignal): Promise<User> => target.me(mergeSignals(inner, signal));
				case "downloadSitePath":
					// 落盘下载同样是一条长命请求（64 MiB 传输）：作用域取消必须能打断它，
					// 否则工具调用被取消后，下载还在后台把文件写完（取消黑洞的另一种形态）。
					return (sitePath: string, options: ReadOptions = {}) =>
						target.downloadSitePath(sitePath, {
							...options,
							signal: mergeSignals(options.signal, signal),
						});
				default:
					// 未拦截的成员（close / dispose / runtimeStatus / mask / 计量…）绑到真实实现，
					// `this` 不是 Proxy —— 私有字段与箭头字段都按原样工作。
					return (value as (...args: unknown[]) => unknown).bind(target) as typeof value;
			}
		},
	});
}
