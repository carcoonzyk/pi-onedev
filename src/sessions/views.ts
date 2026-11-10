/**
 * 会话注册表的**只读视图**（pi-onedev#173）。
 *
 * 独立成文件的两个理由：① store.ts 已到 300 行基准线（拆视图而不是删注释）；② 这些形状是
 * W6 doctor 的消费面，把它们与状态机放在同一文件会让"哪些是只读契约"看不出来。
 *
 * 🔴 全部字段**非秘密**：没有 token、没有 Authorization、没有 vaultKey 值、没有可逆指纹。
 * `sessionKey` / `scopeKey` 是 sha256 前 16/24 hex，只用于"这是哪一代"的比对。
 */
export interface SessionSnapshot {
	sessionKey: string;
	scopeKey: string;
	generation: number;
	configPath: string;
	server: string;
	login: string;
	credentialKind: "token" | "vaultKey";
	inFlight: number;
	retiredGenerations: number;
	me: { upstreamAttempts: number; upstreamOk: number; cacheHits: number };
	credentialResolutions: number;
	lastAuth: { ok: boolean; at: number; code?: string } | null;
}

export interface InvalidateResult {
	invalidated: true;
	sessionKey: string;
	generation: number;
	retiredGenerations: number;
	inFlight: number;
}
