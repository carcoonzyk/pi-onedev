/**
 * 已解析凭证的**唯一**登记处（pi-onedev#173 轮 2 / P2-2）。
 *
 * 为什么单独一层：`SessionStore` 解析出的 token 有两个消费者——① daemon 回错误的脱敏
 * （`runtime.ts` 的 redact）、② 诊断日志的脱敏（`log.ts`）。轮 1 只有 ① 存在，于是
 * "日志不写凭证"是一条**没有实现、也没有测试**的口径（靠人工 grep）。
 *
 * 现在两者读同一份登记：谁解析出密钥谁 add，脱敏与日志都从这里取。凭证只驻留内存，
 * 不落盘、不进 wire、不进状态快照。
 */
export interface SecretSink {
	/** 登记一把已解析的凭证（幂等）。 */
	add(secret: string): void;
	/** 当前已知的凭证（每次现取，供脱敏使用）。 */
	all(): readonly string[];
}

export function createSecretSink(initial: readonly string[] = []): SecretSink {
	const set = new Set<string>();
	for (const secret of initial) if (secret.length > 0) set.add(secret);
	return {
		add(secret: string): void {
			if (secret.length > 0) set.add(secret);
		},
		all(): readonly string[] {
			return [...set];
		},
	};
}
