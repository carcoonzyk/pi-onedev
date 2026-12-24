/**
 * 结构化错误码的读取口径（pi-onedev#192）。
 *
 * 本仓有**两套面**（`src/runtime/error.ts` 的注释写明了分工）：
 *  - 业务/共享判据把码挂在**信封**上（`OneDevError.code`，工具层直接分支）；
 *  - 协议层把码挂在**病因**上（`OneDevError.cause.code`，doctor 消费）。
 * 所以"这是不是一个结构化 VALIDATION"必须两处都看 —— 只看一处会漏掉另一半的真实错误。
 */
import { OneDevError } from "../../src/runtime/error.js";

function structuredCodes(err: unknown): string[] {
	if (!(err instanceof OneDevError)) return [];
	const codes: string[] = [];
	if (err.code !== undefined) codes.push(err.code);
	if (err.cause?.code !== undefined) codes.push(err.cause.code);
	return codes;
}

export function hasCode(err: unknown, code: string): boolean {
	return structuredCodes(err).includes(code);
}
