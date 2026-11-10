/**
 * 守卫：传输 pin 的**运行时闸门**（pi-onedev#175 轮 5；reviewer R4 / P1-1）。
 *
 * ---------------------------------------------------------------------------
 * 要拦的形态（第 4 轮仍逃逸的两个向量）
 * ---------------------------------------------------------------------------
 * 轮 3/4 的兜底是 test/setup.ts 里的一次 beforeAll 采样 + 一套**语法枚举** census。
 * reviewer 每次换一种等价写法就绕过（r1/r3/r4 三连 mutation_probes_passed: false）：
 *   (a) **采样点**：同一个 pin 挪进 beforeEach（或任何 beforeAll 之后才生效的钩子），
 *       且接收者用别名（const e = process.env; Object.assign(e, …)）⇒ 7/7 全绿；
 *   (b) **取值分类**：value.includes("direct") 大小写敏感，而生产 transportKind()
 *       是 trim().toLowerCase() ⇒ vi.stubEnv("PI_ONEDEV_TRANSPORT","DIRECT")
 *       在生产语义上就是 direct，却被 census 算成"非 direct"⇒ 7/7 全绿。
 *
 * 修法不是"再加一种语法分支"，而是把判据下沉成**运行时闸门**：
 *   1. process.env 的 env 属性被换成一层 Proxy（installTransportPinGate()，由
 *      test/setup.ts 在任何用例文件加载之前装上）。于是**任何接收者、任何 API、
 *      任何时机**的写入（赋值 / Object.assign / defineProperty / Reflect.set /
 *      vi.stubEnv / 整对象替换）都必然经过同一个 set / defineProperty 陷阱 ——
 *      这是**对象层面的接线**，不是源码文本层面的拼写。
 *   2. 记账时的分类**调用生产谓词** transportKind()
 *      ⇒ "DIRECT" / " Direct " 与 "direct" 同义，"dial-up" 归 invalid。
 *   3. test/setup.ts 的 beforeEach 采样 + afterEach 结账：用例结束后仍有 direct/invalid
 *      写入 ⇒ 该用例判红（reviewer M-3 的 beforeEach pin 因此必红，且与钩子注册次序无关）。
 *   4. 只有 EXPLICIT_DIRECT_SWITCH_FILES 里的差分/默认值守卫能显式 opt-out
 *      （allowExplicitTransportSwitch()），本文件对这两个调用点做**双向对账**。
 */
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { transportKind } from "../../src/client-factory.js";
import { identifierCallSites, repoRel, tsFilesUnder } from "../support/source-census.js";
import {
	TRANSPORT_ENV_KEY,
	allowExplicitTransportSwitch,
	classifyTransportLiteral,
	classifyTransportValue,
	drainTransportPinViolations,
	formatTransportPinViolations,
	transportPinGateInstalled,
} from "../support/transport-pin-gate.js";
import { EXPLICIT_DIRECT_SWITCH_FILES } from "../support/transport-whitelists.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const KEY = TRANSPORT_ENV_KEY;

/** 恢复"未设置 = 生产默认 uds"（删除不产生账目）。 */
function resetEnv(): void {
	delete process.env[KEY];
}

/** 直接把生产键写成指定取值（语句形态：避免 assignment-in-expression 的写法）。 */
function writePin(value: string): void {
	process.env[KEY] = value;
}

/** 写一次 pin，返回闸门记下的账目（读完即清，避免污染 setup 的 afterEach 结账）。 */
function recordOf(write: () => void): ReturnType<typeof drainTransportPinViolations> {
	write();
	const pins = drainTransportPinViolations();
	resetEnv();
	return pins;
}

describe("guard: 传输 pin 运行时闸门（pi-onedev#175 轮 5）", () => {
	it("闸门由 setup 装上：任何接收者 / 任何 API 写 direct 都被记账（对象层接线，不是拼写枚举）", () => {
		expect(
			transportPinGateInstalled(),
			"test/setup.ts 没有装传输 pin 闸门（下面的所有行为判据都会静默失效）"
		).toBe(true);

		// 每一条都是"等价写法"，不是同一种语法的变体：接收者、API、时长都不同。
		const writers: Array<[string, () => void]> = [
			[
				"direct-assign",
				() => {
					process.env.PI_ONEDEV_TRANSPORT = "direct";
				},
			],
			[
				"alias-receiver",
				() => {
					// reviewer M-3 的形态：接收者是别名，不是 process.env 字面量。
					const aliasEnv = process.env;
					Object.assign(aliasEnv, { [KEY]: "direct" });
				},
			],
			[
				"element-access-alias",
				() => {
					const aliasEnv = process.env;
					aliasEnv[KEY] = "Direct";
				},
			],
			[
				"define-property",
				() =>
					Object.defineProperty(process.env, KEY, {
						value: "direct",
						configurable: true,
						enumerable: true,
						writable: true,
					}),
			],
			["reflect-set", () => void Reflect.set(process.env, KEY, "DIRECT")],
			["vi-stub-env", () => void vi.stubEnv(KEY, "direct")],
			[
				"whole-env-replacement",
				() => {
					process.env = { ...process.env, [KEY]: "direct" };
				},
			],
		];

		for (const [label, write] of writers) {
			vi.unstubAllEnvs();
			resetEnv();
			drainTransportPinViolations();
			const pins = recordOf(write);
			expect(
				pins.map((p) => p.kind),
				`${label} 写法没有经过闸门（该 pin 会静默生效，守卫却全绿）`
			).toEqual(["direct"]);
		}
		vi.unstubAllEnvs();
		resetEnv();

		// 负控：生产默认（空串 / uds）与"删除变量"都不是 pin，不得记账。
		expect(recordOf(() => writePin(""))).toEqual([]);
		expect(recordOf(() => writePin("uds"))).toEqual([]);
		expect(recordOf(() => writePin("UDS"))).toEqual([]);
		expect(
			recordOf(() => {
				delete process.env[KEY];
			})
		).toEqual([]);
	});

	it("记账与结账走生产谓词：DIRECT / Direct / 空白 与 direct 同义，dial-up 归 invalid", () => {
		// 🔴 reviewer R4 / M-5 的正控：大小写敏感判据会把这条算成"非 direct"。
		expect(classifyTransportValue("DIRECT"), '"DIRECT" 在生产语义上就是 direct').toBe("direct");
		expect(classifyTransportValue("Direct")).toBe("direct");
		expect(classifyTransportValue("  direct\n")).toBe("direct");
		expect(classifyTransportValue("")).toBe("uds");
		expect(classifyTransportValue("UDS")).toBe("uds");
		expect(classifyTransportValue("dial-up")).toBe("invalid");
		// 判据与生产过程同源：合法取值的结论必须逐条等于 transportKind()。
		for (const raw of ["", "uds", "UDS", " direct ", "DIRECT"]) {
			expect(classifyTransportValue(raw), `${raw} 与生产谓词不同源`).toBe(
				transportKind({ [KEY]: raw } as NodeJS.ProcessEnv)
			);
		}
		// 非法取值在生产里是 CONFIG_INVALID，不是"悄悄当 uds"。
		expect(() => transportKind({ [KEY]: "dial-up" } as NodeJS.ProcessEnv)).toThrow();

		// 源码字面量入口：字面量走同一生产判据；表达式**不能假装知道**（必须点名，不许洗白）。
		expect(classifyTransportLiteral('"DIRECT"')).toBe("direct");
		expect(classifyTransportLiteral("'Direct'")).toBe("direct");
		expect(classifyTransportLiteral('""')).toBe("uds");
		expect(classifyTransportLiteral('"uds"')).toBe("uds");
		expect(classifyTransportLiteral('"dial-up"')).toBe("invalid");
		expect(classifyTransportLiteral('transport === "direct" ? "direct" : ""')).toBe("unproven");
		expect(classifyTransportLiteral("process.env.SOME_TRANSPORT")).toBe("unproven");
	});

	it("显式 opt-out 是作用域，不是文件级豁免：作用域内不记账，作用域外照记", () => {
		expect(recordOf(() => writePin("direct"))).toHaveLength(1);
		allowExplicitTransportSwitch("闸门自证：模拟差分守卫的显式开关");
		expect(
			recordOf(() => writePin("direct")),
			"显式 opt-out（allowExplicitTransportSwitch）没有放行显式开关"
		).toEqual([]);
	});

	it("opt-out 在用例结束后自动失效（下一用例写入必须重新被记账）", () => {
		// 上一条用例结束时 setup 的 afterEach 必须复位放行状态，否则白名单会"粘住"。
		expect(recordOf(() => writePin("direct"))).toHaveLength(1);
	});

	it("opt-out 调用点与白名单双向对账：只有点名文件能放行自己", () => {
		const files = tsFilesUnder(path.join(ROOT, "test")).map((file) => ({
			rel: repoRel(ROOT, file.rel),
			text: file.text,
		}));
		const callers = [
			...new Set(
				identifierCallSites(files, ["allowExplicitTransportSwitch"]).map((hit) => hit.rel)
			),
		].sort();
		expect(callers, "只有差分/默认值守卫能显式 opt-out（其余文件写了就是放宽判据）").toEqual(
			Object.keys(EXPLICIT_DIRECT_SWITCH_FILES).sort()
		);
		for (const [rel, reason] of Object.entries(EXPLICIT_DIRECT_SWITCH_FILES)) {
			expect(reason.length, `${rel} 的白名单理由不能为空`).toBeGreaterThan(10);
		}

		// 判据自证：import 在、调用不在 ⇒ 不算 opt-out；注释/字符串里的同名文本也不算。
		expect(
			identifierCallSites(
				[
					{
						rel: "probe.ts",
						text:
							'import { allowExplicitTransportSwitch } from "./transport-pin-gate.js";\n' +
							"// allowExplicitTransportSwitch() 只是注释\n" +
							'const s = "allowExplicitTransportSwitch()";\n',
					},
				],
				["allowExplicitTransportSwitch"]
			)
		).toEqual([]);
		expect(
			identifierCallSites(
				[{ rel: "probe.ts", text: 'allowExplicitTransportSwitch("差分守卫");' }],
				["allowExplicitTransportSwitch"]
			).map((hit) => hit.rel)
		).toEqual(["probe.ts"]);
	});

	it("结账文案点名取值与写入点（红的时候能定位到真的那一行）", () => {
		const pins = recordOf(() => writePin("direct"));
		const text = formatTransportPinViolations(pins);
		expect(text).toContain('"direct"');
		expect(text).toContain("transport-pin-gate.guard.test.ts");
	});
});
