/**
 * Direct 构造计数（pi-onedev#175 轮 7 建，轮 8 去掉身份判定）。
 *
 * ---------------------------------------------------------------------------
 * 一条**运行时**事实，不是语法事实
 * ---------------------------------------------------------------------------
 * 轮 3–6 的判据都在测试源码里找"Direct 的构造写法"：AST 扫 `new DirectOneDevClient(`、
 * 扫 import 说明符、白名单双向对账。reviewer 每轮换一种**等价拼写**就绕过（别名 import /
 * `import * as m` / 元素访问 / `require` 解构 …）—— 判据落在拼写上，就永远有下一种拼法。
 *
 * 于是事实源下移到构造函数本身：任何形态的构造（别名、命名空间、动态 import、被生产代码
 * 间接构造）都必然执行构造函数体。结算点在 `test/setup.ts` 的 `afterEach`，判据是
 * `test/support/direct-construction-judge.ts`（纯函数）。
 *
 * ---------------------------------------------------------------------------
 * 轮 8：账本**只记次数**，不问"谁构造的"
 * ---------------------------------------------------------------------------
 * 轮 7 曾给 daemon 会话开一个豁免：拿 `new Error().stack` 的**立即调用者栈帧字符串**去匹配
 * `/[/\\]sessions[/\\]store\.(?:ts|js):\d+/`，命中就记成"daemon 的构造"。那是又一处
 * **按拼写认身份**：reviewer S-1 用一个 `test/sessions/store.ts` 就把整份用例洗白
 * （`P1:daemon-exemption-frame-spoof`）。stack 本身也不是安全边界（`Error.prepareStackTrace`
 * 可伪造）。
 *
 * 轮 8 的处置是删掉豁免这个概念：账本只有`次数`一个字段，构造一律 +1；**范围**改由判据
 * 一侧的受管业务清单（`BUSINESS_UDS_FILES`，39 个真驱动 UDS 夹具的回归文件）回答。清单之外
 * 的文件（传输适配器 / 故障注入 / **进程内**跑 daemon store 的用例 / 探针）压根不在范围内 ⇒
 * 不需要任何豁免机制，也就没有可冒充的身份。daemon 跑在**子进程**里，它那些 Direct 构造
 * 从来不进本进程的账本，天然不在范围内。
 *
 * 顺带：构造函数不再抓栈（r7 P2-2），发布产物里只剩一次自增。
 *
 * ---------------------------------------------------------------------------
 * 为什么挂在 globalThis 上（不是模块级 let）
 * ---------------------------------------------------------------------------
 * 同一进程里存在**两个模块图**：vitest 直接转译的 `src/`，与测试从 `dist/` 动态 import
 * 的构建产物（业务用例验的就是 Pi 真正加载的那份）。模块级变量会分裂成两本账：
 * 构造发生在 dist 图、读发生在 src 图 ⇒ 恒 0 的假绿。用 `Symbol.for` 做键，两个图拿到
 * 同一个槽位，构造在哪边都记在同一本账上。
 *
 * 纪律：本模块只被 `DirectOneDevClient` 的构造函数与测试夹具消费，**不进工具面**
 * （不是 Agent 工具参数、不进 golden、不进错误信封）。
 */

/** 进程级账本：只有一个事实 —— 自上次结算以来构造了几次。 */
interface Ledger {
	count: number;
}

/** 进程级槽位（src / dist 两个模块图共享；Symbol.for 跨图稳定）。 */
type LedgerHost = { [slot: symbol]: Ledger | undefined };

const SLOT = Symbol.for("pi-onedev.direct-constructions");

/** 取（或建）本进程的账本槽。 */
function ledger(): Ledger {
	const host = globalThis as LedgerHost;
	const current = host[SLOT];
	if (current !== undefined) return current;
	const fresh: Ledger = { count: 0 };
	host[SLOT] = fresh;
	return fresh;
}

/** 构造函数里的记账点（唯一写入方）：任何形态的构造都只是 +1。 */
export function noteDirectConstruction(): void {
	ledger().count += 1;
}

/**
 * 读出账本里的次数。
 *
 * 🔴 fail-closed（轮 8 实测补的）：槽位存在但**形状不认识** ⇒ 抛，而不是当成 0。
 * 触发场景很现实：`dist/` 是构建产物（不入库），业务用例从 dist 图构造、结算从 src 图读数；
 * 若 dist 是**旧版本**编译的（旧账本形状 `{explicit, daemonSession}`），读 `count` 会得到
 * `undefined` —— 于是"记账了但没人看见"，结算恒放行，整套守卫静默失效（r8 的 M1a 变异
 * 就是这样被吃掉的）。把不认识当成 0 就是把失败态伪装成成功态；这里选响亮失败。
 */
function countOf(current: Ledger | undefined): number {
	if (current === undefined) return 0;
	if (typeof current.count === "number") return current.count;
	throw new Error(
		"pi-onedev: Direct 构造账本形状不认识（src 与 dist 的 runtime/direct-construction-census 不是同一版？）—— 先 npm run build 重建 dist 再跑测试。"
	);
}

/** 读出并清零（`test/setup.ts` 的 afterEach 结算；读一次归零，跨用例不污染）。 */
export function takeDirectConstructions(): number {
	const host = globalThis as LedgerHost;
	const current = host[SLOT];
	host[SLOT] = { count: 0 };
	return countOf(current);
}
