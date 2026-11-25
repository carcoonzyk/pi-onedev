/**
 * pi 版本窗守卫的判定核心（pi-onedev#43，地图 infra#21 双窗迁移）。
 *
 * 本模块只做**纯函数判定**，不碰 fs —— 便于测试既能测真实 package.json，
 * 又能对同一批断言喂变异夹具（负控）。fs 侧只负责把文件读成 `unknown` 传进来。
 *
 * ---------------------------------------------------------------------------
 * 为什么是这四条断言（缺一即方向错误）
 * ---------------------------------------------------------------------------
 * 基准由地图 infra#21 裁定的「恒为 1.0」**前移**到脚手架基线（地图 infra#46 的
 * Destination 明令：pi 的 devDependencies 基准由 `^1.0.0` 前移到 `^1.6.0`，对齐
 * pi-ts-toolkit 0.3.0）。前移不等于"跟着宿主当前版本走"：它仍是一条**只前移、
 * 不随宿主回退**的基线。**0.99.2 是兼容下界**（实测过的最老宿主），不是基准。于是：
 *
 *  1. `pkg.pi-peer-window` —— peer 区间必须**覆盖全部已实测版本**（0.99.2 / 1.0.0）。
 *     上界砍回 `<1.0.0` 会把实测过的 1.0.0 排除在窗外 ⇒ 红。
 *  2. `pkg.pi-dev-baseline` —— devDep 必须**恰为** `^1.6.0`（脚手架基线）。写成
 *     `^0.99.2` 是"把兼容下界当基准"（方向错误）；**回退到上一轮基准 `^1.0.0`
 *     同样红**——基线只能前移，判据始终是对 `PI_DEV_BASELINE` 的**严格相等**。
 *  3. `pkg.host-modules-not-in-dependencies` —— pi 1.0 的
 *     `dist/core/resource-loader.js:18-29` 有 `HOST_PROVIDED_EXTENSION_PACKAGES`
 *     硬告警：宿主任定的扩展包若放进 `dependencies`，装载时告警
 *     「Installed copies can bypass the extension loader and create duplicate
 *     runtime modules」。故宿主任定模块只能落在 `peerDependencies` ⇒ 红。
 *  4. `pkg.host-modules-peer-dev-dual` —— 宿主任定模块须与 `devDependencies`
 *     **双落**（peer 让宿主提供、dev 让本地能编译）。任一侧单独出现 ⇒ 红。
 *
 * 本仓的特有面：`src/index.ts:14` 有**运行时** `import { Type } from "typebox"`
 * （非 type-only），而 `typebox` 是 0.99.2 与 1.0.0 都内建依赖的宿主包
 * （两版 `package.json.dependencies.typebox` 均为 `1.3.27`）。迁移前它只躺在
 * devDependencies，靠宿主提升到运行期——正是第 4 条要钉住的形态。
 *
 * ---------------------------------------------------------------------------
 * 反向断言纪律（本模块的核心不变量，对应地图红线「严禁恒真判据充当门禁」）
 * ---------------------------------------------------------------------------
 * **任何无法判定的输入一律判红，绝不判绿。** 不认识的 range 语法 `satisfies()`
 * 返回 null，`versionWindowChecks()` 把 null 当不通过。若语法不认识就放行，
 * 本模块就是恒真判据。
 */

// 最小 semver 引擎拆在同目录 `./semver.ts`（本文件只管 package.json 侧的断言）。
import { satisfies } from "./semver.ts";

/** pi 主包名。 */
export const PI_PKG = "@earendil-works/pi-coding-agent";

/**
 * 已实测通过的宿主版本集合；peer 区间必须**逐个**覆盖。
 *
 * ⚠️ 防空集恒真：本集合若为空，第 1 条断言会因 `missed.length === 0` 而**永远判绿**。
 * `versionWindowChecks()` 对空集显式判红，测试亦有独立伴随断言，双重守住。
 */
export const PI_VERIFIED_VERSIONS: readonly string[] = ["0.99.2", "1.0.0"];

/**
 * devDependencies 的基准规格 —— 本仓对齐的**脚手架基线**
 * （pi-ts-toolkit 0.3.0；地图 infra#46 Destination：`^1.0.0` → `^1.6.0`）。
 * 语义是"只前移、不随宿主回退"，因此上一轮基准 `^1.0.0` 现在属于**违反项**。
 */
export const PI_DEV_BASELINE = "^1.6.0";

/**
 * 宿主任定的扩展包全集，抄自 pi 1.0.0 实装的
 * `dist/core/resource-loader.js` 中 `HOST_PROVIDED_EXTENSION_PACKAGES`
 * （本票已对隔离沙箱实装的 1.0.0 逐行核对，非记忆抄写）。
 *
 * ⚠️ 防空集恒真：空集会让第 3、4 条断言变成恒真（没有任何名字可命中），
 * 故同样由 `versionWindowChecks()` 显式判红 + 测试伴随断言。
 *
 * 【已知漂移风险】此为常量快照。上游若扩充该集合，本仓需同步；已记入工单残留项。
 */
export const HOST_PROVIDED_PACKAGES: ReadonlySet<string> = new Set([
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@mariozechner/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@sinclair/typebox",
	"typebox",
]);

export interface VersionWindowVerdict {
	id: string;
	pass: boolean;
	detail: string;
}

// ---------------------------------------------------------------------------
// package.json 版本窗 / 宿主模块卫生检查
// ---------------------------------------------------------------------------

function depMap(pkg: Record<string, unknown>, field: string): Record<string, unknown> {
	const v = pkg[field];
	return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
	return typeof v === "string" ? v : null;
}

function sortedNames(map: Record<string, unknown>, pred: (name: string) => boolean): string[] {
	return Object.keys(map).filter(pred).sort();
}

/** 1) peer 区间必须覆盖全部已实测版本。 */
function checkPeerWindow(
	peers: Record<string, unknown>,
	verifiedVersions: readonly string[]
): VersionWindowVerdict {
	const id = "pkg.pi-peer-window";
	if (verifiedVersions.length === 0) {
		// 防空集恒真：没有实测版本可校验时，"覆盖全部" 是恒真命题 ⇒ 判红。
		return { id, pass: false, detail: "已实测版本集合为空，peer 覆盖性无法校验（防空集恒真）" };
	}
	const peer = str(peers[PI_PKG]);
	if (peer === null) {
		return { id, pass: false, detail: `peerDependencies 缺少 ${PI_PKG}` };
	}
	const missed = verifiedVersions.filter((v) => satisfies(v, peer) !== true);
	if (missed.length > 0) {
		return {
			id,
			pass: false,
			detail:
				`peer "${peer}" 未覆盖已实测版本 ${missed.join(", ")}` +
				`（已实测集合 ${verifiedVersions.join(" / ")} 须全部落在兼容窗内）`,
		};
	}
	return {
		id,
		pass: true,
		detail: `peer "${peer}" 覆盖已实测版本 ${verifiedVersions.join(" / ")}`,
	};
}

/** 2) devDep 必须恰为基准（`PI_DEV_BASELINE`，现为脚手架基线 `^1.6.0`）。 */
function checkDevBaseline(devDeps: Record<string, unknown>): VersionWindowVerdict {
	const id = "pkg.pi-dev-baseline";
	const dev = str(devDeps[PI_PKG]);
	if (dev !== PI_DEV_BASELINE) {
		return {
			id,
			pass: false,
			detail: `devDependencies ${PI_PKG}="${String(dev)}" ≠ 基准 "${PI_DEV_BASELINE}"。基准随脚手架前移（pi-ts-toolkit 0.3.0 / infra#46）且不随宿主回退；写成 ^0.99.2 是把兼容下界当基准，回退到 ^1.0.0 是把上一轮基准当基准（同为方向错误）。`,
		};
	}
	return {
		id,
		pass: true,
		detail: `devDependencies ${PI_PKG}="${PI_DEV_BASELINE}"（脚手架基线，只前移不回退）`,
	};
}

/** 3) 宿主任定模块不得出现在 dependencies（否则触发 loader 的重复运行时模块告警）。 */
function checkHostNotInDependencies(
	deps: Record<string, unknown>,
	hostPackages: ReadonlySet<string>
): VersionWindowVerdict {
	const id = "pkg.host-modules-not-in-dependencies";
	if (hostPackages.size === 0) {
		// 防空集恒真：宿主模块名单为空时，本断言无任何名字可命中 ⇒ 判红。
		return { id, pass: false, detail: "宿主任定模块名单为空，本断言无鉴别力（防空集恒真）" };
	}
	const offenders = sortedNames(deps, (name) => hostPackages.has(name));
	if (offenders.length > 0) {
		return {
			id,
			pass: false,
			detail: `dependencies 含宿主任定模块 ${offenders.join(", ")}。pi 1.0 loader 会对它告警「Installed copies can bypass the extension loader and create duplicate runtime modules」；宿主提供的包只能放 peerDependencies。`,
		};
	}
	return {
		id,
		pass: true,
		detail: `dependencies 无宿主任定模块（共 ${Object.keys(deps).length} 个运行时依赖）`,
	};
}

/**
 * 4) 宿主任定模块须与 devDependencies **双落**：peer 让宿主提供、dev 让本地能编译。
 * 任一侧单独出现 ⇒ 判红（peer 缺 → 宿主不认；dev 缺 → 本地编不过）。
 */
function checkHostPeerDevDual(
	peers: Record<string, unknown>,
	devDeps: Record<string, unknown>,
	hostPackages: ReadonlySet<string>
): VersionWindowVerdict {
	const id = "pkg.host-modules-peer-dev-dual";
	if (hostPackages.size === 0) {
		return { id, pass: false, detail: "宿主任定模块名单为空，本断言无鉴别力（防空集恒真）" };
	}
	const peerNames = sortedNames(peers, (name) => hostPackages.has(name));
	const devNames = sortedNames(devDeps, (name) => hostPackages.has(name));
	const peerOnly = peerNames.filter((name) => !devNames.includes(name));
	const devOnly = devNames.filter((name) => !peerNames.includes(name));
	if (peerOnly.length > 0 || devOnly.length > 0) {
		const parts: string[] = [];
		if (peerOnly.length > 0)
			parts.push(`仅在 peerDependencies: ${peerOnly.join(", ")}（本地编不过）`);
		if (devOnly.length > 0) parts.push(`仅在 devDependencies: ${devOnly.join(", ")}（宿主不提供）`);
		return {
			id,
			pass: false,
			detail: `宿主任定模块未与 devDependencies 双落 —— ${parts.join("；")}`,
		};
	}
	return {
		id,
		pass: true,
		detail: `宿主任定模块 peer/dev 双落一致（${peerNames.join(", ") || "无"}）`,
	};
}

/** 判定集合的覆盖参数（默认用本模块常量）。 */
export interface VersionWindowInput {
	/** 已实测通过的宿主版本集合；peer 区间必须逐个覆盖。 */
	verifiedVersions?: readonly string[];
	/** 宿主任定模块名单；空集合会让相关断言无鉴别力。 */
	hostPackages?: ReadonlySet<string>;
}

/**
 * 对 package.json 产出全部版本窗断言。纯函数：只读传入的 pkg，不碰 fs。
 * `pkg` 传任何东西（包括 null / 字符串 / 空集合）都不抛错，只可能判红。
 *
 * @param input 仅供测试注入**退化集合**（空/未定义）以验证防空集恒真分支；生产调用
 *             一律走默认常量，**不得**用它放宽门禁。
 */
export function versionWindowChecks(
	pkg: unknown,
	input: VersionWindowInput = {}
): VersionWindowVerdict[] {
	const p = (pkg !== null && typeof pkg === "object" ? pkg : {}) as Record<string, unknown>;
	const peers = depMap(p, "peerDependencies");
	const devDeps = depMap(p, "devDependencies");
	const deps = depMap(p, "dependencies");
	return [
		checkPeerWindow(peers, input.verifiedVersions ?? PI_VERIFIED_VERSIONS),
		checkDevBaseline(devDeps),
		checkHostNotInDependencies(deps, input.hostPackages ?? HOST_PROVIDED_PACKAGES),
		checkHostPeerDevDual(peers, devDeps, input.hostPackages ?? HOST_PROVIDED_PACKAGES),
	];
}

/** 只返回判红的断言（门禁脚本与测试共用）。 */
export function failingChecks(pkg: unknown): VersionWindowVerdict[] {
	return versionWindowChecks(pkg).filter((c) => !c.pass);
}
