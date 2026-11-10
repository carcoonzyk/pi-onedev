/**
 * 传输 pin 的运行时闸门（pi-onedev#175 轮 5；reviewer R4 / P1-1）。
 *
 * ---------------------------------------------------------------------------
 * 为什么是"闸门"而不是"再写一套语法枚举"
 * ---------------------------------------------------------------------------
 * r1/r3/r4 三连 mutation_probes_passed: false，形态完全一致：守卫用**源码文本**去判
 * "有没有人把全局传输钉成 direct"，于是 reviewer 每轮换一种**等价写法**就绕过
 * （元素访问 / Object.assign / defineProperty / Reflect.set / stubEnv 对象重载 /
 * 整对象替换 / 别名接收者 / beforeAll 之后的钩子里再写）。判据由写法决定 ⇒ 永远有下一种写法。
 *
 * 这里的判据改成**对象层面**：process.env 的 env 属性被换成一层 Proxy，于是任何接收者
 * （别名也算）、任何 API、任何时机对 PI_ONEDEV_TRANSPORT 的写入都必须经过同一个
 * set / defineProperty 陷阱。写进去的取值**不按拼写分类**，而是交给生产谓词
 * transportKind()（trim + toLowerCase）—— "DIRECT" 与 "direct" 同义，"dial-up" 是
 * CONFIG_INVALID 而不是"悄悄当 uds"。
 *
 * 三道消费：
 *   1. test/setup.ts：beforeEach 采样（生产默认必须仍是 uds）+ afterEach 结账
 *      （用例期间任何非 uds 写入 ⇒ 该用例判红）；
 *   2. test/guards/transport-pin-gate.guard.test.ts：逐种写法自证 + 分类正控；
 *   3. test/guards/business-uds-transport.guard.test.ts：取值分类走
 *      classifyTransportLiteral()（同一份生产谓词），不再用 includes("direct")。
 */
import { createRequire } from "node:module";

import { transportKind } from "../../src/client-factory.js";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");

export const TRANSPORT_ENV_KEY = "PI_ONEDEV_TRANSPORT";
const KEY = TRANSPORT_ENV_KEY;

/** 生产判据的三种结论（与 src/client-factory.ts 的 transportKind 同源）。 */
export type TransportClass = "uds" | "direct" | "invalid";
/** 源码字面量入口多一档：非字面量表达式 ⇒ 不能假装知道。 */
export type TransportLiteralClass = TransportClass | "unproven";

export interface TransportPinViolation {
	/** 写进去的取值（字符串化）。 */
	value: string;
	/** 生产判据的结论（只有非 uds 才会记账）。 */
	kind: Exclude<TransportClass, "uds">;
	/** 写入点调用栈（第一帧 = 真的写 pin 的那一行）。 */
	where: string;
}

let installed = false;
let allowance = 0;
let realEnv: NodeJS.ProcessEnv | null = null;
let proxy: NodeJS.ProcessEnv | null = null;
const violations: TransportPinViolation[] = [];

/**
 * 生产判据：取值 ⇒ uds / direct / invalid。
 * 不复制 transportKind 的规则（trim/lowercase/未知值抛错），直接调用它。
 */
export function classifyTransportValue(raw: unknown): TransportClass {
	const text = raw === undefined || raw === null ? "" : String(raw);
	try {
		return transportKind({ [KEY]: text } as NodeJS.ProcessEnv);
	} catch {
		return "invalid";
	}
}

/** 源码字面量入口：字面量走同一生产判据；表达式/拼装值一律 "unproven"（必须点名，不许洗白）。 */
export function classifyTransportLiteral(sourceText: string): TransportLiteralClass {
	const sf = ts.createSourceFile(
		"transport-literal.ts",
		`const __value = ${sourceText};`,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	let literal: string | undefined;
	sf.forEachChild((node) => {
		if (!ts.isVariableStatement(node)) return;
		for (const decl of node.declarationList.declarations) {
			let init = decl.initializer;
			if (init === undefined) continue;
			while (ts.isParenthesizedExpression(init)) init = init.expression;
			if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
				literal = init.text;
			}
		}
	});
	return literal === undefined ? "unproven" : classifyTransportValue(literal);
}

/** 写入点的调用栈（去掉报错行与本模块自己的两帧）。 */
function siteOfWrite(): string {
	const stack = new Error("transport pin write").stack ?? "<no stack>";
	return stack
		.split("\n")
		.slice(3, 9)
		.map((line) => line.trim())
		.join("\n");
}

/** 记一笔账：放行作用域内不记；生产判据说 uds 的也不记（空串 = 生产默认）。 */
function note(value: unknown): void {
	if (allowance > 0) return;
	const kind = classifyTransportValue(value);
	if (kind === "uds") return;
	violations.push({
		value: value === undefined || value === null ? "" : String(value),
		kind,
		where: siteOfWrite(),
	});
}

/** 装上闸门：把 process.env 换成一层记录写入的 Proxy（幂等）。 */
export function installTransportPinGate(): void {
	if (installed) return;
	const descriptor = Object.getOwnPropertyDescriptor(process, "env");
	// Node 把 process.env 定义成访问器；但如果宿主（测试运行器）已经把它换成了普通数据属性，
	// 就退化成"自己托管这份引用"。两种形态都由下面同一层 Proxy 记账。
	const originalGet = descriptor?.get;
	const originalSet = descriptor?.set;
	let dataValue: NodeJS.ProcessEnv = process.env;
	const readRealEnv = (): NodeJS.ProcessEnv =>
		originalGet === undefined ? dataValue : (originalGet.call(process) as NodeJS.ProcessEnv);
	realEnv = readRealEnv();
	Object.defineProperty(process, "env", {
		configurable: true,
		enumerable: descriptor.enumerable ?? true,
		get(): NodeJS.ProcessEnv {
			if (realEnv === null) realEnv = readRealEnv();
			if (proxy === null) {
				const target: object = realEnv;
				proxy = new Proxy(target, {
					set(targetObject, key, value): boolean {
						if (key === KEY) note(value);
						return Reflect.set(targetObject, key, value);
					},
					defineProperty(targetObject, key, attribute): boolean {
						if (key === KEY && "value" in attribute) note(attribute.value);
						return Reflect.defineProperty(targetObject, key, attribute);
					},
				}) as NodeJS.ProcessEnv;
			}
			return proxy;
		},
		set(next: unknown): void {
			// 整对象替换是一条独立的逃逸面：先按生产判据记账，再交给 Node 原来的 setter。
			if (next !== null && typeof next === "object") {
				note((next as NodeJS.ProcessEnv)[KEY]);
			}
			if (originalSet === undefined) dataValue = next as NodeJS.ProcessEnv;
			else originalSet.call(process, next);
			// setter 可能换掉 env 的身份 ⇒ 重新绑定 Proxy 到新的真实对象。
			realEnv = readRealEnv();
			proxy = null;
		},
	});
	installed = true;
}

/** 闸门是否装上（setup.ts 没接线时，守卫的第一条断言立刻红）。 */
export function transportPinGateInstalled(): boolean {
	return installed;
}

/** 显式 opt-out：**作用域**（用例级），不是文件级豁免；由 setup 的 afterEach 复位。 */
export function allowExplicitTransportSwitch(_reason: string): void {
	allowance += 1;
}

/** 复位放行作用域（setup 的 afterEach 调用）。 */
export function resetTransportPinAllowance(): void {
	allowance = 0;
}

/** 结账：返回并清空当前累计的 pin 写入。 */
export function drainTransportPinViolations(): TransportPinViolation[] {
	return violations.splice(0);
}

/** 违规的报错文案（守卫与 setup 共用一份格式）。 */
export function formatTransportPinViolations(pins: readonly TransportPinViolation[]): string {
	return pins
		.map((pin) => `  - "${pin.value}"（生产判据 = ${pin.kind}）写入于\n${pin.where}`)
		.join("\n");
}
