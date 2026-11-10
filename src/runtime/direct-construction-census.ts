/**
 * Direct 构造计数（pi-onedev#175 轮 7）：一条**运行时**事实，不是语法事实。
 *
 * ---------------------------------------------------------------------------
 * 为什么不在 test/ 里数语法
 * ---------------------------------------------------------------------------
 * 轮 3–6 的判据都是"在测试源码里找 Direct 的构造写法"：AST 扫 `new DirectOneDevClient(`、
 * 扫 import 说明符、白名单双向对账。reviewer 每轮换一种**等价拼写**就绕过（别名 import /
 * `import * as m` / 元素访问 / `require` 解构 …）—— 判据落在拼写上，就永远有下一种拼法。
 *
 * 轮 7 把这条守卫的**事实源**下移到构造函数本身：任何形态的构造（别名、命名空间、
 * 动态 import、被生产代码间接构造……）都必然执行 `new DirectOneDevClient(` 的构造函数体，
 * 于是计数不可能被拼写绕过。结算点在 `test/setup.ts` 的 `afterEach`，判据是
 * `test/support/direct-construction-judge.ts`（纯函数，白名单 = EXPLICIT_DIRECT_FILES）。
 *
 * ---------------------------------------------------------------------------
 * 为什么挂在 globalThis 上（不是模块级 let）
 * ---------------------------------------------------------------------------
 * 同一进程里存在**两个模块图**：vitest 直接转译的 `src/`，与测试从 `dist/` 动态 import
 * 的构建产物（业务用例验的就是 Pi 真正加载的那份）。模块级变量会分裂成两本账：
 * 构造发生在 dist 图、读发生在 src 图 ⇒ 恒 0 的假绿。用 `Symbol.for` 做键，两个图拿到
 * 同一个槽位，构造在哪边都记在同一本账上。
 *
 * ---------------------------------------------------------------------------
 * 唯一的豁免：daemon 会话自己的构造（**按调用者判定，不按被调者拼写**）
 * ---------------------------------------------------------------------------
 * `src/sessions/store.ts` 在为新一代替换会话时**必须**构造 Direct —— 那是 daemon 侧生产
 * 行为本身（Pi 进程仍然只走 UDS），测试只是驱动它。若把这类构造也算进"测试侧直接构造"，
 * 每一条 in-process 的会话存储用例都会假红，白名单就得为它们开洞（那才是真的放宽判据）。
 *
 * 所以这里看的是**立即调用者**：只有 `sessions/store` 发起的构造记 daemon 账，其余一律记
 * explicit 账。判定不依赖任何测试侧写法，且封死方向是自洽的：想靠"把构造搬进生产代码"
 * 来逃避计数，就必须在 src 里新增构造点 —— 那被 `transport-defaults.guard` 的 src 侧
 * 构造点计数（Pi 层零 Direct / Uds 仅 factory / Direct 仅 store）当场拦下。
 * 调用栈解析不出来时**按 explicit 记账**（fail-closed：宁可假红，不可假绿）。
 *
 * 纪律：本模块只被 `DirectOneDevClient` 的构造函数与测试夹具消费，**不进工具面**
 * （不是 Agent 工具参数、不进 golden、不进错误信封）。
 */

/** 构造函数在自己栈里的帧特征（src 与 dist 两种布局都成立）。 */
const CONSTRUCTOR_FRAME = "new DirectOneDevClient (";

/** daemon 会话的唯一构造点（src 侧构造点由 transport-defaults.guard 冻结）。 */
const DAEMON_SESSION_SITE = /[/\\]sessions[/\\]store\.(?:ts|js):\d+/;

interface Ledger {
	/** 测试侧显式构造（结算判据只看这一本）。 */
	explicit: number;
	/** daemon 会话内部构造（生产行为，不计入测试侧判据）。 */
	daemonSession: number;
}

/** 进程级槽位（src / dist 两个模块图共享；Symbol.for 跨图稳定）。 */
type LedgerHost = { [slot: symbol]: Ledger | undefined };

const SLOT = Symbol.for("pi-onedev.direct-constructions");

/** 构造函数的**立即调用者**栈帧；解析不出来返回 undefined（调用方按 explicit 记账）。 */
function callerFrame(stack: string | undefined): string | undefined {
	if (stack === undefined) return undefined;
	const lines = stack.split("\n");
	const at = lines.findIndex((line) => line.includes(CONSTRUCTOR_FRAME));
	return at >= 0 ? lines[at + 1] : undefined;
}

/** 构造函数里的记账点（唯一写入方）。 */
export function noteDirectConstruction(): void {
	const host = globalThis as LedgerHost;
	const current = host[SLOT] ?? { explicit: 0, daemonSession: 0 };
	const site = callerFrame(new Error().stack);
	if (site !== undefined && DAEMON_SESSION_SITE.test(site)) current.daemonSession += 1;
	else current.explicit += 1;
	host[SLOT] = current;
}

/** 读出并清零（测试夹在用例之间结算；读一次就归零，跨用例不污染）。 */
export function takeDirectConstructions(): number {
	const host = globalThis as LedgerHost;
	const current = host[SLOT];
	host[SLOT] = { explicit: 0, daemonSession: 0 };
	return current?.explicit ?? 0;
}
