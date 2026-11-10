/**
 * 守卫：config 阶段的**配置病因**（pi-onedev#171 轮 3 / W-3，修轮 2 reviewer 的 W-3）。
 *
 * ---------------------------------------------------------------------------
 * 病史
 * ---------------------------------------------------------------------------
 * 轮 2 只把「构造期 server URL 写坏」两处接上了 `configInvalidCause`（见
 * `config-cause.guard.test.ts`），而 `src/config.ts` 里真正会拦住用户的**配置加载/解析/
 * 账号解析**错误仍抛裸 `Error`：缺 server、缺 token+vaultKey、account 不是对象、
 * JSON 解析失败、top-level 不是对象、closedStates/reopenState 形状错、states 别名形状错、
 * 无配置文件、unknown account、无账号可解析 —— 11 个抛出点。
 *
 * 裸 `Error` 的后果不是"报错不好看"，而是**病因塌缩**：信封 code 恒 `UNKNOWN`、`cause`
 * 为空，于是 W6 doctor 分不出"配置文件写坏了"（行动：改配置）与"网络不通"（行动：查网络）。
 * 两条完全相反的行动路线被映射到同一个码上，等于没有码。
 *
 * 修法口径：这些抛出点全部改抛 `OneDevError` + `configInvalidCause(msg)`
 * ⇒ `{code:"CONFIG_INVALID", phase:"config", attempts:0}`（零网络，所以 attempts 必须 0）；
 * **message 文本逐字不变**（用户可见文案是契约，`test/config.test.ts` 的正则也在钉它）。
 *
 * 🔴 破坏性证明靶点：删掉任一处的 `configInvalidCause(...)` 传参（原子变异、count==1），
 * 本文件对应的 `expect(err.cause?.code)` / `expect(err).toBeInstanceOf(OneDevError)` 那行
 * 必须红 —— 不是红在模糊的 `toBeDefined()`。
 *
 * 🔴 W-2 口径 delta（本文件一并钉死）：这些错误从裸 `Error` 变 `OneDevError` 后，工具信封
 * 走 `errorEnvelope()` 的 OneDevError 分支，message **不再拼** `pi-onedev error: ` 前缀
 * （形状/code/语义不变）。这是**已声明的契约**、不是意外：见 `src/errors.ts`
 * `errorEnvelope` 上方注释与文件末尾第二组用例。
 *
 * 表驱动 + 逐行点名：每一行是**一类真实的配置写坏形态**，断言用 `message` 逐字相等
 * （唯一例外是 JSON 解析失败——Node 自带的 parser 文案随版本变，用正则圈住前缀）。
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, readStateConfig, resolveAccount } from "../../src/config.js";
import { errorEnvelope } from "../../src/errors.js";
import { OneDevError } from "../../src/runtime/error.js";

/** 假凭据：只用于证明"配置值绝不进病因"。 */
const CANARY = "w3-config-secret-canary-0123456789";
const SANDBOX = mkdtempSync("/mnt/tmp/w3-config-guard-");
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

let seq = 0;
/** 落一份 0600 配置文件；`body` 是字符串时原样写入（用来制造 JSON 解析失败）。 */
function writeConfig(body: unknown): string {
	const path = join(SANDBOX, `config-${seq}.json`);
	seq += 1;
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
	chmodSync(path, 0o600);
	return path;
}

/** 抓住抛出物：必须是 OneDevError（否则后面每一行都会红在"cause 缺失"上）。 */
function catchError(name: string, call: () => unknown): OneDevError {
	try {
		call();
	} catch (err) {
		expect(err, `没抛在 config 阶段：${name}`).toBeInstanceOf(OneDevError);
		return err as OneDevError;
	}
	throw new Error(`期望 config 阶段抛错，但它成功了：${name}`);
}

interface Row {
	/** 用例名（红的时候直接点名是哪一类配置写坏）。 */
	name: string;
	/** 写进配置文件的内容；`null` ⇒ 故意不写文件（"无配置文件"形态）。 */
	file: unknown;
	/** 生产入口调用（传配置文件路径）。 */
	call: (configPath: string) => unknown;
	/** 期望 message（逐字；`RegExp` 只给 JSON 解析失败用）。 */
	expected: (configPath: string) => string | RegExp;
}

/** 合法账号尾缀，让"形状错"与"账号数据本身不合法"分得开。 */
const OK_ACCOUNT = { server: "https://onedev.test", token: CANARY };

const ROWS: Row[] = [
	{
		name: "account 缺 server",
		file: { defaultAccount: "a", accounts: { a: { token: CANARY } } },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) => `pi-onedev: cannot parse config file ${p}: account "a" is missing "server"`,
	},
	{
		name: "account 既无 token 也无 vaultKey",
		file: { defaultAccount: "b", accounts: { b: { server: "https://onedev.test" } } },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) =>
			`pi-onedev: cannot parse config file ${p}: account "b" needs either "token" or "vaultKey"`,
	},
	{
		name: "account 不是对象",
		file: { defaultAccount: "c", accounts: { c: "not-an-object" } },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) => `pi-onedev: cannot parse config file ${p}: account "c" must be an object`,
	},
	{
		name: "JSON 解析失败（文件被写坏）",
		// 故意把 canary 留在被截断的 JSON 里：Node 的 parser 文案只报位置，不含输入片段。
		file: `{"defaultAccount":"v","accounts":{"v":{"server":"https://onedev.test","token":"${CANARY}"`,
		call: (p) => loadConfig({ configPath: p, env: {} }),
		// Node 自带 parser 的细节文案随版本变，只圈住可依赖的前缀（位置/措辞由 Node 决定）。
		expected: () => /^pi-onedev: cannot parse config file .*: /,
	},
	{
		name: "top-level JSON 不是对象（数组）",
		file: "[]",
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) => `pi-onedev: cannot parse config file ${p}: top-level JSON must be an object`,
	},
	{
		name: "closedStates 形状错（不是数组）",
		file: { defaultAccount: "d", accounts: { d: OK_ACCOUNT }, closedStates: "Closed" },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) =>
			`pi-onedev: cannot parse config file ${p}: pi-onedev: config "closedStates" must be a non-empty array of non-empty strings (e.g. ["Closed", "Discarded"])`,
	},
	{
		name: "reopenState 形状错（空串）",
		file: { defaultAccount: "e", accounts: { e: OK_ACCOUNT }, reopenState: "" },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) =>
			`pi-onedev: cannot parse config file ${p}: pi-onedev: config "reopenState" must be a non-empty string (e.g. "Open")`,
	},
	{
		name: "states 别名表形状错（值是数字）",
		file: { defaultAccount: "f", accounts: { f: OK_ACCOUNT }, states: { inProgress: 42 } },
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) =>
			`pi-onedev: cannot parse config file ${p}: pi-onedev: config "states" must be an object of alias → non-empty state name, e.g. {"inProgress": "In Progress"}`,
	},
	{
		name: "无配置文件且无 PI_ONEDEV_TOKEN",
		file: null,
		call: (p) => loadConfig({ configPath: p, env: {} }),
		expected: (p) =>
			`pi-onedev: no config file at ${p} and no PI_ONEDEV_TOKEN set. Create the config (chmod 600) or export PI_ONEDEV_TOKEN.`,
	},
	{
		name: "unknown account",
		file: { defaultAccount: "a", accounts: { a: OK_ACCOUNT } },
		call: (p) => resolveAccount("nobody", { configPath: p, env: {} }),
		expected: () => `pi-onedev: unknown account "nobody". Available accounts: a`,
	},
	{
		name: "无账号可解析（无 param / 无 env / 无 defaultAccount）",
		file: { accounts: { z: OK_ACCOUNT } },
		call: (p) => resolveAccount(undefined, { configPath: p, env: {} }),
		expected: () =>
			`pi-onedev: no account resolved (no "account" param, no PI_ONEDEV_TOKEN, no defaultAccount). Available accounts: z`,
	},
];

describe("guard: config 阶段病因（pi-onedev#171 轮 3 / W-3）", () => {
	it("11 个配置抛出点逐类点名：CONFIG_INVALID / config / attempts=0 / 文案逐字不变 / 不泄密", () => {
		// 空集恒真防线：表被掏空 ⇒ 红。
		expect(ROWS.length).toBe(11);
		for (const row of ROWS) {
			const path = row.file === null ? join(SANDBOX, "absent.json") : writeConfig(row.file);
			const err = catchError(row.name, () => row.call(path));
			const expected = row.expected(path);
			if (typeof expected === "string") {
				expect(err.message, `文案变了：${row.name}`).toBe(expected);
			} else {
				expect(err.message, `文案变了：${row.name}`).toMatch(expected);
			}
			// 病因四要素（决议 #168）：code / phase / 脱敏 message / attempts。
			expect(err.cause?.code, `cause.code 缺：${row.name}`).toBe("CONFIG_INVALID");
			expect(err.cause?.phase, `cause.phase 缺：${row.name}`).toBe("config");
			expect(err.cause?.attempts, `attempts 不该有网络尝试：${row.name}`).toBe(0);
			expect(err.cause?.message, `cause.message 与 message 不同源：${row.name}`).toBe(err.message);
			// 配置**值**（token）绝不进病因：文案里只许出现账号名/路径。
			expect(
				JSON.stringify({ message: err.message, cause: err.cause }),
				`泄密：${row.name}`
			).not.toContain(CANARY);
			// W-2：信封仍是三键，code 不变（UNKNOWN，没有 HTTP 状态），message 即 err.message。
			expect(errorEnvelope(err), `信封形状变了：${row.name}`).toEqual({
				status: "error",
				code: "UNKNOWN",
				message: err.message,
			});
		}
	});

	it("tool-runtime.stateConfig() 的直接入口也带病因（不经过 loadConfig 的包装）", () => {
		// `stateConfig()` 在账号解析成功后直接调 readStateConfig(config)。
		const err = catchError("readStateConfig 直接入口", () =>
			readStateConfig({ closedStates: [], states: {} })
		);
		expect(err.message).toBe(
			'pi-onedev: config "closedStates" must be a non-empty array of non-empty strings (e.g. ["Closed", "Discarded"])'
		);
		expect([err.cause?.code, err.cause?.phase, err.cause?.attempts]).toEqual([
			"CONFIG_INVALID",
			"config",
			0,
		]);
	});

	it("census 兜底：src/config.ts 里不再有裸 `throw new Error(`（新增抛出点同域扫描）", () => {
		// 行为用例只能覆盖**已知**的 11 个抛出点；这条按目录读源码做全域扫描，
		// 让"以后又加了一个裸 Error"也红。它不是主判据（主判据是上面逐类行为断言）。
		const src = readFileSync(new URL("../../src/config.ts", import.meta.url), "utf8");
		expect(src.match(/throw new Error\(/g) ?? []).toEqual([]);
	});
});

describe("W-2 口径 delta：OneDevError 分支不拼 `pi-onedev error: ` 前缀（已声明的契约）", () => {
	it("config 阶段 OneDevError ⇒ 三键，message 就是 err.message（少的是重复前缀，不是形状）", () => {
		const path = writeConfig({ defaultAccount: "a", accounts: { a: OK_ACCOUNT } });
		const err = catchError("信封 delta", () =>
			resolveAccount("nobody", { configPath: path, env: {} })
		);
		const envelope = errorEnvelope(err);
		expect(Object.keys(envelope).sort()).toEqual(["code", "message", "status"]);
		expect(envelope).toEqual({ status: "error", code: "UNKNOWN", message: err.message });
		// 旧口径（裸 Error 分支）会产出 `pi-onedev error: pi-onedev: unknown account …`：
		// 同一句话被前缀两次。改成 OneDevError 后只剩 err.message 自带的那一个。
		expect(envelope.message.startsWith("pi-onedev error: ")).toBe(false);
		expect(envelope.message.startsWith("pi-onedev: ")).toBe(true);
	});

	it("非 OneDevError 的裸抛出物仍拼前缀（两条分支并存，delta 只发生在其一）", () => {
		expect(errorEnvelope(new Error("boom"))).toEqual({
			status: "error",
			code: "UNKNOWN",
			message: "pi-onedev error: boom",
		});
	});
});
