/**
 * 守卫：凭证阶段的结构化病因（pi-onedev#171 轮 2，修轮 1 的 P1-1 + P2-3）。
 *
 * ---------------------------------------------------------------------------
 * 病史（轮 1 reviewer 的原子变异 B）
 * ---------------------------------------------------------------------------
 * 轮 1 只有 `src/vault.ts` 的三处 `credentialCause(...)` 在生产，却**零断言**：
 * 把 `cause: credentialCause("CREDENTIAL_MISSING", message)` 删掉，vault + 四个 cause
 * 相关测试文件 23 个用例**全绿**。这就是「事实源有了消费者、消费者却可被静默删除」——
 * 本票新增的 phase/code 事实源不得带着这种缺口合入（决议 #168 要求 code、phase、脱敏
 * message、attempts 四要素齐全）。
 *
 * ---------------------------------------------------------------------------
 * 为什么走真实子进程而不是 mock fetcher
 * ---------------------------------------------------------------------------
 * 三种码的分类逻辑**住在 `defaultVaultFetcher` 里**（它读 stderr 判 LOCKED/UNAVAILABLE），
 * 用注入 fetcher 直接 reject 一个现成的 OneDevError 只能证明"我把错误原样抛出去"，
 * 证明不了"真实的 pi-vault-rust 失败形态被分到正确的行动路线"。所以这里把
 * `PI_VAULT_BIN` 指向一个**真的脚本**，走真实的 `execFile` → 真实 stderr/exit code/空
 * stdout 边界。**不用 mock**。
 *
 * 四态（都是生产里真的会发生的形态，对应三条不同行动路线）：
 *   1. 既无 token 又无 vaultKey   ⇒ CREDENTIAL_MISSING     （行动：补 token 或配 vaultKey）
 *   2. stderr 说 vault is locked  ⇒ CREDENTIAL_LOCKED      （行动：解锁 vault）
 *   3. 其它 stderr（bin 不存在）  ⇒ CREDENTIAL_UNAVAILABLE （行动：查 vaultKey / 装 bin）
 *   4. 空 secret                  ⇒ CREDENTIAL_UNAVAILABLE （行动：查 vaultKey）
 *
 * `attempts` 的口径：**credential 阶段一次 HTTP 都没发**，所以 attempts 恒为 0（把
 * "没发出去的请求"记成一次尝试会让 W6 doctor 的"最近错误阶段/重试次数"说谎）。
 *
 * 🔴 破坏性证明靶点：删掉 `src/vault.ts` 里任一 `cause: credentialCause(...)`
 * （轮 1 reviewer 的变异 B），本文件必须红在**点名 code 的那一行**（`expect(...code)`），
 * 不是红在模糊的 `toBeDefined()`。
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OneDevError } from "../../src/runtime/error.js";
import type { FailureCause } from "../../src/runtime/failure.js";
import type { ResolvedAccount } from "../../src/types.js";
import { classifyVaultStderr, resolveCredential } from "../../src/vault.js";

/** 假 vault 可执行文件：**真的**被 execFile 执行（不是 mock 对象）。 */
const BIN_DIR = mkdtempSync("/mnt/tmp/w1-vault-bin-");
const BIN = join(BIN_DIR, "pi-vault-rust");

/**
 * 假 secret：出现在**失败**调用的 stdout 上（vault 有时会先打日志/进度再失败）。
 * 它绝不许出现在病因 message 里——message 只由 key 与 stderr 派生。
 */
const LEAK_CANARY = "w1-vault-canary-secret-0123456789";

function installBin(script: string): void {
	writeFileSync(BIN, `#!/bin/sh\n${script}\n`, "utf8");
	chmodSync(BIN, 0o755);
}

const ORIGINAL_BIN = process.env.PI_VAULT_BIN;
process.env.PI_VAULT_BIN = BIN;

afterAll(() => {
	// 还原注入点：Reflect.deleteProperty 而非 `delete`（biome noDelete）；
	// 赋 `undefined` 会把环境变量变成字面量 "undefined"，那是另一种谎。
	if (ORIGINAL_BIN === undefined) Reflect.deleteProperty(process.env, "PI_VAULT_BIN");
	else process.env.PI_VAULT_BIN = ORIGINAL_BIN;
	rmSync(BIN_DIR, { recursive: true, force: true });
});

function account(extra: Partial<ResolvedAccount> = {}): ResolvedAccount {
	return { name: "vault-probe", server: "https://onedev.invalid", token: "", ...extra };
}

/** 抓 OneDevError 并返回它的结构化病因（reject 值不是 OneDevError 就当场判红）。 */
async function causeOf(promise: Promise<unknown>): Promise<FailureCause | undefined> {
	try {
		await promise;
	} catch (err) {
		expect(err).toBeInstanceOf(OneDevError);
		return (err as OneDevError).cause;
	}
	throw new Error("expected resolveCredential to reject, but it resolved");
}

describe("guard: 凭证阶段结构化病因（pi-onedev#171 轮 2 / P1-1）", () => {
	it("① 既无 token 又无 vaultKey ⇒ CREDENTIAL_MISSING / credential / attempts=0", async () => {
		installBin("exit 0");
		const cause = await causeOf(resolveCredential(account()));

		expect(cause).toBeDefined();
		expect(cause?.code).toBe("CREDENTIAL_MISSING");
		expect(cause?.phase).toBe("credential");
		expect(cause?.attempts).toBe(0); // credential 阶段不发 HTTP ⇒ 不是一次尝试
		expect(cause?.message).toContain("neither token nor vaultKey");
		expect(cause?.message).not.toContain(LEAK_CANARY);
	});

	it("② stderr 说 vault is locked ⇒ CREDENTIAL_LOCKED / credential / attempts=0", async () => {
		// 真实形态：vault 被锁时 CLI 以非零码退出，stderr 里说 locked；
		// stdout 上还残留一段缓冲（里面**有** canary）——病因不许把它带出来。
		installBin(`printf '%s\\n' '${LEAK_CANARY}'\nprintf 'error: vault is locked\\n' >&2\nexit 1`);
		const cause = await causeOf(resolveCredential(account({ vaultKey: "onedev:locked-key" })));

		expect(cause).toBeDefined();
		expect(cause?.code).toBe("CREDENTIAL_LOCKED");
		expect(cause?.phase).toBe("credential");
		expect(cause?.attempts).toBe(0);
		expect(cause?.message).toContain("vault is locked");
		expect(cause?.message).toContain("onedev:locked-key");
		// 🔴 脱敏：失败调用的 stdout（可能含密钥材料）绝不进病因消息。
		expect(cause?.message).not.toContain(LEAK_CANARY);
	});

	it("③ 其它 stderr（bin 缺失的 ENOENT）⇒ CREDENTIAL_UNAVAILABLE / credential", async () => {
		installBin("printf 'ENOENT: no such file or directory\\n' >&2\nexit 2");
		const cause = await causeOf(resolveCredential(account({ vaultKey: "onedev:missing-key" })));

		expect(cause).toBeDefined();
		expect(cause?.code).toBe("CREDENTIAL_UNAVAILABLE");
		expect(cause?.phase).toBe("credential");
		expect(cause?.attempts).toBe(0);
		expect(cause?.message).toContain("ENOENT");
		expect(cause?.message).not.toContain(LEAK_CANARY);
	});

	it("④ 空 secret（stdout 只有空白）⇒ CREDENTIAL_UNAVAILABLE / credential", async () => {
		installBin("printf '   \\n'\nexit 0");
		const cause = await causeOf(resolveCredential(account({ vaultKey: "onedev:empty-key" })));

		expect(cause).toBeDefined();
		expect(cause?.code).toBe("CREDENTIAL_UNAVAILABLE");
		expect(cause?.phase).toBe("credential");
		expect(cause?.attempts).toBe(0);
		expect(cause?.message).toContain("empty secret");
		expect(cause?.message).not.toContain(LEAK_CANARY);
	});

	it("结构契约：每条病因恰好四键、JSON 可序列化、phase 恒为 credential", async () => {
		installBin("printf 'error: vault is locked\\n' >&2\nexit 1");
		const causes = [
			await causeOf(resolveCredential(account())),
			await causeOf(resolveCredential(account({ vaultKey: "onedev:k1" }))),
		];
		for (const cause of causes) {
			expect(Object.keys(cause ?? {}).sort()).toEqual(["attempts", "code", "message", "phase"]);
			expect(cause?.phase).toBe("credential");
			expect(JSON.parse(JSON.stringify(cause))).toEqual(cause);
		}
	});
});

describe("guard: vault stderr 的 LOCKED 判据（pi-onedev#171 轮 2 / P2-3）", () => {
	/**
	 * 正负样本表。负控里的 `blocked by policy` 是轮 1 的真缺陷：旧正则
	 * `/\block(?:ed)?\b|is locked|locked/i` 最后那个**裸 `locked`** 会命中文
	 * "b**locked**" 里的子串，把「策略拒绝写入」误判成「vault 被锁」——两条行动路线
	 * 完全不同（解锁 vs 查策略/权限），误判会让 doctor 指引用户去解锁一个没锁的 vault。
	 */
	const LOCKED_SAMPLES = [
		"error: vault is locked",
		"VAULT_LOCKED",
		"vault: keyring locked",
		"vault is LOCKED (run: pi-vault-rust unlock)",
	];
	const NOT_LOCKED_SAMPLES = [
		"blocked by policy",
		"vault write blocked by policy",
		"vault is unlocked",
		"ENOENT: no such file or directory",
		"permission denied (keyring readonly)",
		"vault get failed: exit 2",
		"request blocked: egress policy",
	];

	it("正样本：真的锁了 ⇒ CREDENTIAL_LOCKED", () => {
		for (const sample of LOCKED_SAMPLES)
			expect(classifyVaultStderr(sample), `误判为未锁：${sample}`).toBe("CREDENTIAL_LOCKED");
	});

	it("🔴 负样本：只说 blocked/unlocked ⇒ CREDENTIAL_UNAVAILABLE（不得误判为 LOCKED）", () => {
		expect(NOT_LOCKED_SAMPLES.length).toBeGreaterThanOrEqual(7); // 表被掏空 ⇒ 红
		for (const sample of NOT_LOCKED_SAMPLES)
			expect(classifyVaultStderr(sample), `误判为 LOCKED：${sample}`).toBe(
				"CREDENTIAL_UNAVAILABLE"
			);
	});
});
