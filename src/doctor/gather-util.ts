/**
 * 采集用的小工具（pi-onedev#176）：结构化错误收窄、有界超时、非秘密元数据。
 *
 * 单独成文件只是为了让 `gather.ts` 停在健康尺寸以内；这里没有业务判据。
 */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OneDevError } from "../runtime/error.js";

export interface StructuredError {
	code: string | undefined;
	message: string;
}

export function structured(err: unknown): StructuredError {
	if (err instanceof OneDevError) return { code: err.cause?.code, message: err.message };
	if (err instanceof Error) return { code: undefined, message: err.message };
	return { code: undefined, message: String(err) };
}

/** 结构化病因的完整投影（code / phase / attempts / status）——doctor 报告里逐项写出来。 */
export function detailsOf(err: unknown): {
	code?: string;
	phase?: string;
	attempts?: number;
	status?: number;
	message: string;
} {
	const base = structured(err);
	const cause = err instanceof OneDevError ? err.cause : undefined;
	const status = err instanceof OneDevError ? err.status : undefined;
	return {
		...(base.code === undefined ? {} : { code: base.code }),
		...(cause === undefined ? {} : { phase: cause.phase, attempts: cause.attempts }),
		...(status === undefined ? {} : { status }),
		message: base.message,
	};
}

export function statOrNull(path: string): { mode: number; size: number } | null {
	try {
		const st = statSync(path);
		return { mode: st.mode & 0o777, size: st.size };
	} catch {
		return null;
	}
}

export interface LstatFacts {
	mode: number;
	isDirectory: boolean;
	isSocket: boolean;
	isSymlink: boolean;
	uid: number;
}

export function lstatOrNull(path: string): LstatFacts | null {
	try {
		const st = lstatSync(path);
		return {
			mode: st.mode & 0o777,
			isDirectory: st.isDirectory(),
			isSocket: st.isSocket(),
			isSymlink: st.isSymbolicLink(),
			uid: st.uid,
		};
	} catch {
		return null;
	}
}

/** 有界等待：doctor 的每一项都必须自己会超时（单项失败不阻断其余项）。 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${String(ms)}ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** 扩展版本（非秘密；读不到就空串，不编造）。 */
export function packageVersion(): string {
	try {
		const pkg = JSON.parse(
			readFileSync(new URL("../../package.json", import.meta.url), "utf8")
		) as { version?: unknown };
		return typeof pkg.version === "string" ? pkg.version : "";
	} catch {
		return "";
	}
}

/** 当前已加载的扩展模块路径（诊断"到底加载了哪一份产物"）。 */
export function loadedModulePath(): string {
	try {
		return fileURLToPath(import.meta.url);
	} catch {
		return "";
	}
}

/** 本次体检可解析到的**秘密材料**（只用于 report.ts 的单点脱敏，绝不进报告）。 */
export function secretsOf(
	env: NodeJS.ProcessEnv,
	account: { token?: string; vaultKey?: string } | null
): string[] {
	const out = new Set<string>();
	if (account?.token) out.add(account.token);
	if (account?.vaultKey) out.add(account.vaultKey);
	if (env.PI_ONEDEV_TOKEN) out.add(env.PI_ONEDEV_TOKEN);
	return [...out];
}
