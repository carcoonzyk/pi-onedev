/**
 * 传输白名单（唯一事实源；pi-onedev#175 轮 5）。
 *
 * ---------------------------------------------------------------------------
 * 为什么单独成文件
 * ---------------------------------------------------------------------------
 * 这些清单原先住在 `test/guards/business-uds-transport.guard.test.ts`（380 行、5 类职责，
 * reviewer R4 / W-4 已点到尺寸与职责过载）。轮 5 把它们抽成数据模块，于是**同一份**清单
 * 同时被两条守卫消费（业务 UDS 守卫 + 传输 pin 闸门守卫），不会出现"第二份白名单"。
 *
 * 纪律：每个条目都必须带**可核对**的理由；守卫对清单做**双向对账**（点名了却没发生 ⇒ 红，
 * 发生了却没点名 ⇒ 红）。往这里加条目 = 放宽判据，必须能在工单里解释。
 */

/**
 * 允许**显式**构造 `DirectOneDevClient` 的文件（传输适配器 / 差分 / 病因探针）。
 *
 * 判据不是"这个文件看起来像什么"，而是"它的断言对象是不是传输实现本身"：
 * 业务语义、工具注册面、Codemode 一律**不得**出现在这里。
 */
export const EXPLICIT_DIRECT_FILES: Record<string, string> = {
	"test/body-encoding.test.ts": "fetch 桩上的 wire 编码（正文逐字上线）",
	"test/wire-hygiene.test.ts": "fetch 桩上的 WIRE_HYGIENE 拦截面",
	"test/runtime-contract.test.ts": "Direct 实现满足统一契约 / 计量形状",
	"test/runtime-failure.test.ts": "Direct 传输的病因分类（真关端口/真 401）",
	"test/runtime-metrics.test.ts": "Direct 计量：凭证/请求/建连三本账",
	"test/ready-query.test.ts":
		"仅 wire 编码：fetch 桩上对 URLSearchParams 逐字断言（零网络、零上游）；业务行为已由 ready.test.ts 经真 UDS 夹具覆盖",
	"test/session-generation.test.ts": "daemon 测试里的 Direct 对照探针（代际账目比对）",
	"test/session-me-redaction.test.ts": "Direct.mask() 的脱敏语义",
	"test/uds-isomorphism.test.ts": "Direct ↔ UDS 同构差分（必须同时持有两个实现）",
	"test/guards/cancellation-fetch.guard.test.ts": "Direct fetch 层的取消底线",
	"test/guards/config-cause.guard.test.ts": "Direct 构造期的 CONFIG_INVALID 病因",
	"test/guards/foolproof-cause.guard.test.ts": "withFoolproof 的病因传播（真网络条件）",
	"test/guards/paging-signal.guard.test.ts": "分页取消在 Direct/UDS 两条传输上的落脚点",
	"test/guards/pagination-live.guard.test.ts":
		"活体分页互证（PI_ONEDEV_LIVE=1 才跑；对本机真实 OneDev 用产物客户端）",
};

/**
 * 允许把 `PI_ONEDEV_TRANSPORT` 显式设成 direct 的文件（差分/默认值守卫）。
 *
 * 轮 5 起这张表有**第二个消费者**：`transport-pin-gate` 的运行时闸门只对这些文件放行
 * （它们是"显式开关"的断言对象本身），其余任何文件在任何时机写 direct 都会被闸门记账。
 */
export const EXPLICIT_DIRECT_SWITCH_FILES: Record<string, string> = {
	"test/tool-transport-matrix.test.ts": "Direct/UDS 薄差分探针（显式切换，非业务回归）",
	"test/guards/transport-defaults.guard.test.ts": "默认值与显式回退开关的守卫本体",
	"test/guards/transport-pin-gate.guard.test.ts":
		"闸门自证：逐种写法验证写入即记账，写完立即 drain 并复原（不改变生产默认）",
};

/**
 * 装业务环境的原语（**必须在同一文件里被真的调用**）。
 *
 * 判据只认这三个名字是有意的：它们是"装环境"这件事本身。四条 `fake-*-server` 的启动器
 * 内部也经 `startBusinessClient` 装环境，但"传了个假上游"≠"我装了环境"——confidential
 * 的实测反例就是保留 import、删掉 `installBusinessEnv({server})` 仍能通过旧判据
 * （reviewer R4 / M-4）。所以间接形态一律点名，由下面的白名单逐条解释。
 */
export const BUSINESS_ENV_INSTALLERS = [
	"installBusinessEnv",
	"startBusinessClient",
	"withUdsClient",
] as const;

/**
 * 引用 `dist/index.js` 却**不直接调用**环境原语的文件（逐条理由）。
 *
 * 判据：这些文件的断言对象不是"工具的业务行为"——要么只读注册面/构建产物，要么自己显式
 * 控制传输，要么环境由 `fake-*-server` 的启动器间接装好（启动器内部走
 * `startBusinessClient`），要么根本没执行工具。业务模块、四工具注册面、Codemode
 * 一律不得出现在这里（决议 #165 §4）。
 */
export const DIST_ENTRY_WHITELIST: Record<string, string> = {
	"test/guards/golden-generator.guard.test.ts":
		"只跑 gen:golden 生成器自检（读注册面快照），不执行工具",
	"test/guards/pagination-decoupling.guard.test.ts":
		"只读产物路径做静态 census（分页单一真相源），不执行工具",
	"test/guards/tool-cancellation.guard.test.ts":
		"取消守卫：自建 sandbox + 假上游，必须逐用例显式控制传输",
	"test/guards/tool-surface-golden.guard.test.ts": "注册面快照（schema / 实现体指纹），只读不执行",
	"test/guards/transport-defaults.guard.test.ts":
		"传输默认值 / 零-op 守卫：自建一碰就炸的 sandbox 与假 vault",
	"test/smoke.test.ts": "导出面冒烟：只 import 产物模块，不注册也不执行工具",
	"test/guards/ready-blocking-filter.guard.test.ts":
		"环境由 startFakeIssues() 间接装（fake-issues-server 内部经 startBusinessClient）；本文件断言 ready 的阻塞轴，不执行工具",
	"test/tool-transport-matrix.test.ts":
		"薄差分探针：自建 sandbox + writeConfig + 逐用例 stubEnv 装环境（不经业务夹具）",
};
