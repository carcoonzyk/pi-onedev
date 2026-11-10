/**
 * daemon 入口的确定性解析（pi-onedev#173；决议 #166 §1："从当前已加载扩展确定性解析，
 * 不依赖 cwd / 全局 CLI"）。
 *
 * 判据只有一条：**同源推导**——本模块自己的 `import.meta.url`。
 *   - 生产（已构建）：`dist/daemon/ensure.js` ⇒ 同目录 `dist/daemon/main.js`；
 *   - 开发/测试（vitest 直跑 .ts）：`src/daemon/ensure.ts` ⇒ `<repo>/dist/daemon/main.js`。
 * 无法识别 ⇒ CONFIG_INVALID（响亮失败，绝不猜一个路径然后 spawn 一个随机脚本）。
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { OneDevError } from "../runtime/error.js";
import { configInvalidCause } from "../runtime/failure.js";

const ENTRY_FILE = "main.js";
const MODULE_FILES = ["ensure.js", "ensure.ts"];

function configError(message: string): OneDevError {
	return new OneDevError(message, undefined, false, { cause: configInvalidCause(message) });
}

export function resolveDaemonEntry(
	/** **调用方自己的** `import.meta.url`（不是本模块的：默认值会让同源推导指向 entry.ts 自己）。 */
	moduleUrl: string,
	exists: (candidate: string) => boolean = existsSync
): string {
	let here: string;
	try {
		here = fileURLToPath(moduleUrl);
	} catch {
		throw configError(
			`pi-onedev: cannot resolve the daemon entry from module URL ${JSON.stringify(moduleUrl.slice(0, 120))}`
		);
	}
	const dir = path.dirname(here);
	const self = path.basename(here);
	if (!MODULE_FILES.includes(self))
		throw configError(
			`pi-onedev: cannot resolve the daemon entry from ${here}: expected to be loaded from daemon/ensure.(js|ts)`
		);
	const candidate =
		self === "ensure.ts"
			? path.join(dir, "..", "..", "dist", "daemon", ENTRY_FILE)
			: path.join(dir, ENTRY_FILE);
	const resolved = path.resolve(candidate);
	if (!exists(resolved))
		throw configError(
			`pi-onedev: resolved daemon entry ${resolved} does not exist; build the extension first (npm run build)`
		);
	return resolved;
}
