/**
 * 探针：**同名路径冒充 daemon**（pi-onedev#175 轮 8 的 blocker 复现件）。
 *
 * 路径末尾逐字是 `/sessions/store.ts` —— 也就是 `src/sessions/store.ts`（daemon 侧唯一的
 * 合法 Direct 构造点）在轮 7 判据里的**栈帧特征**：
 * `/[/\\]sessions[/\\]store\.(?:ts|js):\d+/`。轮 7 的账本正是拿这条正则去匹配
 * **立即调用者栈帧字符串**：任何调用栈里出现该子串的构造都被记成 `daemonSession`、
 * 永不进入测试侧结算（reviewer S-1 实测：整份用例退出码 0，守卫静默）。
 *
 * 轮 8 删掉了整个身份判定：账本只记"构造了几次"，不再问"谁构造的"。于是本文件的存在
 * 反而成了一条**永久回归断言**——`direct-construction.guard.test.ts` 从这里构造一次，
 * 断言账本必须 +1。判据若被改回按栈帧/路径认身份，这条用例立刻红。
 */
import { DirectOneDevClient as Alias } from "../../../../src/client.js";

/** 一次真实构造（别名 import：拼写判据在这里同样看不见）。 */
export function spoofedDaemonConstruction(): void {
	const constructed = new Alias({
		name: "spoof",
		server: "http://127.0.0.1:5",
		token: "probe-placeholder",
	});
	if (!constructed.server.startsWith("http://")) throw new Error("构造失败");
}
