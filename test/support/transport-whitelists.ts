/**
 * 传输面静态清单（唯一事实源；pi-onedev#175 轮 5 建，轮 8 收窄）。
 *
 * ---------------------------------------------------------------------------
 * 本文件装三类**数据**（判据住在别处，这里不实现任何逻辑）
 * ---------------------------------------------------------------------------
 *  1. `BUSINESS_UDS_FILES` —— **受管业务清单**：业务回归用例的构造结算范围（轮 8）。
 *     只有这份清单里的文件会被断言「本文件的 Direct 构造次数 == 0」；清单外的文件
 *     （传输适配器 / 故障注入 / **进程内**跑 daemon store 的用例）根本不在范围内，
 *     **不需要任何豁免机制**。这正是轮 8 的换向：轮 7 曾用调用栈路径子串认定
 *     "这次构造算 daemon 的"来豁免 store 用例，于是 `test/sessions/store.ts` 这种
 *     同名路径可以静默冒充 daemon（`P1:daemon-exemption-frame-spoof`）。判据有豁免面，
 *     就永远有冒充面；把范围本身写成一份**显式的业务文件清单**之后，豁免这个概念消失。
 *  2. `BUSINESS_ENV_INSTALLERS` —— 装业务环境的原语名（消费者 census 用）。
 *  3. `DIST_ENTRY_WHITELIST` —— 引用 `dist/index.js` 却不直接装环境的文件（逐条理由）。
 *
 * ---------------------------------------------------------------------------
 * 轮 8 净删的东西
 * ---------------------------------------------------------------------------
 * `EXPLICIT_DIRECT_FILES`（14 条"允许显式构造 Direct"的白名单）已整体删除：那是一份
 * **豁免清单**，而新判据只认受管业务清单——适配器/差分用例不在业务清单里，天然放行，
 * 不再需要被"允许"。清单少一份，可被篡改/被冒充的入口就少一个（r7 P2-1 随之消失）。
 *
 * 纪律：往 `BUSINESS_UDS_FILES` 里加条目 = 扩大**受管**范围（更严，不是放宽）；从里面
 * 删条目 = 让一个业务用例退出受管范围，必须能在工单里解释。守卫对这份清单做**双向对账**：
 * 声明的 == 实际调用业务夹具的（任何一个方向的差集都判红）。
 */

/**
 * 受管业务清单：真正驱动 `test/support/business-runtime-fixture.ts`（真 UDS + 真 daemon +
 * 假上游）的回归文件。
 *
 * 判据（两种都跑）：
 *  - **反向**：这些文件里 `takeDirectConstructions()` 必须为 0——业务回归一旦偷偷构造
 *    Direct，整个用例就静默退回直连，而"真 UDS"的断言再也证明不了生产路径；
 *  - **正向**：夹具交付客户端时**自己**断言拿到的是 `UdsOneDevClient` 且 socket 真的存在
 *    （判据在 `business-runtime-fixture.ts` 的 `assertUdsBusinessClient`，不靠拼写）。
 *
 * 55 条来自**实测**（pi-onedev#266 新增 build-problems-tests、#263/#264/#265 新增 builds-read/build-trigger/build-shapes、#218 新增 batch-single-source：它们真起假上游并装业务环境），（把夹具的每次安装按 testPath 记账，跑全量套件后逐条落成数据；
 * pi-onedev#214 返工新增的 leaf-action-reject 走同一条对账入口，不是手填放行；
 * pi-onedev#216 新增的 assignees-mirror / param-face / output-contract 三条守卫同样真起
 * 假上游，故一并纳入受管范围——加条目 = 扩大**受管**面，不是放宽；
 * pi-onedev#221 新增的 frontier-depth（行为）与 frontier-recursion（守卫）同样经
 * `startFakeIssues` 起真 UDS + 假上游，故一并纳入；pi-onedev#226 新增的 anchor-clause-single-source
 * 守卫经 `startFakeIssues` 钉读路径 query 接线，同样纳入；
 * pi-onedev#202 新增的 link-hint-spec 经 `startFakeLinksServer` 起真 UDS + 假上游，同理纳入），
 * 不是按目录猜的；`test/guards/business-uds-transport.guard.test.ts` 会把这 55 条与
 * "调用装环境原语的文件"做双向对账，防止清单腐坏。
 */
export const BUSINESS_UDS_FILES: readonly string[] = [
	"test/act-attachment-audit.test.ts",
	"test/act-schema-introspection.test.ts",
	"test/act-worklog-iterations.test.ts",
	"test/batch-partial-failure.test.ts",
	"test/batch-translation.test.ts",
	"test/build-logs.test.ts",
	"test/build-problems-tests.test.ts",
	"test/builds-read.test.ts",
	"test/build-trigger.test.ts",
	"test/build-shapes.test.ts",
	"test/claim.test.ts",
	"test/default-project.test.ts",
	"test/frontier-depth.test.ts",
	"test/global-urlhint.test.ts",
	"test/guards/anchor-clause-single-source.guard.test.ts",
	"test/guards/attach-recall.guard.test.ts",
	"test/guards/business-uds-transport.guard.test.ts",
	"test/guards/capability-diagnosis.guard.test.ts",
	"test/guards/comment-delete.guard.test.ts",
	"test/guards/comment-edit.guard.test.ts",
	"test/guards/comment-order.guard.test.ts",
	"test/guards/comment-window.guard.test.ts",
	"test/guards/settings-write.guard.test.ts",
	"test/guards/confidential.guard.test.ts",
	"test/guards/description-edits.guard.test.ts",
	"test/guards/description-mode-wiring.guard.test.ts",
	"test/guards/frontier-recursion.guard.test.ts",
	"test/guards/issue-domain-merge.guard.test.ts",
	"test/guards/issue-fields-write.guard.test.ts",
	"test/guards/assignees-mirror.guard.test.ts",
	"test/guards/batch-single-source.guard.test.ts",
	"test/guards/issue-templates.guard.test.ts",
	"test/guards/link-direction.guard.test.ts",
	"test/guards/link-hint-spec.guard.test.ts",
	"test/guards/leaf-action-reject.guard.test.ts",
	"test/guards/list-completeness.guard.test.ts",
	"test/guards/map-guard.guard.test.ts",
	"test/guards/output-contract.guard.test.ts",
	"test/guards/output-projection.guard.test.ts",
	"test/guards/param-face.guard.test.ts",
	"test/guards/read-method.guard.test.ts",
	"test/guards/ready-blocking-filter.guard.test.ts",
	"test/guards/ready-pushdown.guard.test.ts",
	"test/guards/state-transition-target.guard.test.ts",
	"test/guards/transition-fields.guard.test.ts",
	"test/idempotency.test.ts",
	"test/list-pagination.test.ts",
	"test/map-guard.test.ts",
	"test/op-brief.test.ts",
	"test/ready-pushdown.test.ts",
	"test/ready.test.ts",
	"test/ref-resolution.test.ts",
	"test/scoping.test.ts",
	"test/tool-transport-matrix.test.ts",
	"test/transition-close-contract.test.ts",
	"test/v2-architecture.test.ts",
];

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
 * **间接**装环境的原语：四条 `fake-*-server` 启动器。它们在内部经 `startBusinessClient`
 * 建真 UDS 客户端，于是"调用了启动器"的用例文件同样在受管业务范围里。
 *
 * 单列成一组而不是混进 `BUSINESS_ENV_INSTALLERS`：上半组是"装环境"这件事本身（消费者 census
 * 要求调用点出现在**同一文件**里），这一组是"借启动器装环境"（只用于受管清单的双向对账）。
 * 两件事分开写，判据才不会互相冒充。
 */
export const BUSINESS_ENV_INDIRECT = [
	"startFakeActServer",
	"startFakeIssueServer",
	"startFakeIssues",
	"startFakeLinksServer",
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
	"test/guards/doctor-command.guard.test.ts":
		"注册面守卫：只调用构建产物入口（dist 下的 index.js）的默认导出，把 registerTool/registerCommand 收进数组 —— 不执行任何工具、不装业务环境",
	"test/guards/transport-defaults.guard.test.ts":
		"传输默认值 / 零-op 守卫：自建一碰就炸的 sandbox 与假 vault",
	"test/smoke.test.ts": "导出面冒烟：只 import 产物模块，不注册也不执行工具",
	"test/guards/ready-blocking-filter.guard.test.ts":
		"环境由 startFakeIssues() 间接装（fake-issues-server 内部经 startBusinessClient）；本文件断言 ready 的阻塞轴，不执行工具",
	"test/tool-transport-matrix.test.ts":
		"薄传输探针：自建 sandbox + writeConfig 装环境（不经业务夹具）",
	"test/guards/tool-contract.guard.test.ts":
		"声明面守卫：只读产物入口的 registerTool 定义（exposure / outputSchema / structuredContent），不执行任何工具",
	"test/guards/tool-face-split.guard.test.ts":
		"拆面形态守卫：只读产物入口的 registerTool 定义（叶名 / action 开关 / exposure / outputSchema），不执行任何工具",
};

/**
 * **已声明的范围外适配器**：确实需要显式构造 `DirectOneDevClient` 的测试文件（逐条理由）。
 *
 * 为什么需要这份清单（轮 9，r8 判词 P2-1）：r8 的判据范围只有受管业务清单，默认值是**放行** ——
 * 一个新加的测试文件构造真 Direct（不碰业务夹具）就能静默通过（reviewer M-B 实测 exit 0）。
 * 历史 blocker 形态「业务用例悄悄退回直连」因此不再有人看得见。轮 9 把默认值翻成**拒绝**：
 * 构造过 Direct 的测试文件，要么在 `BUSINESS_UDS_FILES` 里（⇒ 红），要么在这里**显式声明**
 * （⇒ 绿），其余一律判红（`UNDECLARED`）。
 *
 * 它不是"豁免表"，而是**需要被复核的声明**（三面钉住，见 `direct-construction.guard.test.ts`）：
 *  - 每条理由长度 > 10（禁止 `""` / `"ok"` 这类占位）；
 *  - 每个键必须是真实存在的 test 文件；
 *  - 键集合与守卫里的**冻结字面量列表**逐条相等 ⇒ 任何新增/删除都必须改两处 = 可见 diff；
 *  - 与受管业务清单不相交，且**业务判定优先**（同一文件同时在两边 ⇒ 仍判红）。
 *
 * 加条目 = 声明"这个文件不是业务回归，构造 Direct 是它的被测对象本身"。业务用例加进来是
 * 无效的（业务判定优先），而新增一个非业务的适配器用例则必然出现在 diff 里。
 */
export const OUT_OF_SCOPE_DIRECT_FILES: Record<string, string> = {
	"test/body-encoding.test.ts":
		"传输适配器：被测对象就是 Direct 客户端的请求正文序列化（不经业务夹具）",
	"test/guards/cancellation-fetch.guard.test.ts":
		"取消守卫：对照 Direct 侧 fetch 层的取消落脚点（上游连接提前关闭），UDS 侧另有独立用例",
	"test/guards/config-cause.guard.test.ts":
		"故障注入：直接构造 Direct 制造配置/凭据成因错误，断言错误信封的 cause 映射",
	"test/guards/direct-construction.guard.test.ts":
		"构造结算守卫自身：负控必须真的构造一次 Direct，才能证明账本与判据是承重的",
	"test/guards/foolproof-cause.guard.test.ts":
		"故障注入：Direct 打不可达上游，断言成因分类不是笼统的 fetch failed",
	"test/guards/paging-signal.guard.test.ts":
		"分页取消守卫：Direct 侧 abort 落在页内 ⇒ 第 2 页请求绝不发出",
	"test/ready-query.test.ts":
		"wire 编码用例：用 Direct + 假 fetch 观测 ready 查询串的百分号编码（不驱动真上游）",
	"test/runtime-contract.test.ts":
		"客户端契约：DirectOneDevClient.prototype 的方法集合必须恰好等于契约（原型本身是被测事实）",
	"test/runtime-failure.test.ts":
		"错误信封/成因差分：Direct 作为契约实现之一被逐条驱动（fetch 层故障注入）",
	"test/runtime-metrics.test.ts":
		"计量账本：Direct 客户端的上游请求/真实建连计数就是被测对象（不是业务回归）",
	"test/session-generation.test.ts":
		"代际隔离：Direct 适配器做对照，证明 daemon 侧代际与直接调用同语义",
	"test/session-me-redaction.test.ts":
		"me 脱敏：Direct 侧响应字节需与 daemon 侧逐字段一致（差分对照物）",
	"test/session-pool-diagnostics.test.ts":
		"进程内跑 daemon store：构造点来自 src/sessions/store.ts 的生产行为，不是测试偷懒直连",
	"test/session-pool-singleflight.test.ts":
		"进程内跑 daemon store：构造点来自 src/sessions/store.ts 的生产行为，不是测试偷懒直连",
	"test/uds-isomorphism.test.ts": "Direct/UDS 同构差分：Direct 就是被测对照物（逐请求字节比较）",
	"test/wire-hygiene.test.ts": "wire 卫生：Direct 侧实际发出的请求字节（头/信封）被逐条断言",
	"test/fixtures/direct-construction/declared-adapter.probe.ts":
		"探针：证明'已声明的范围外适配器'被放行（与 undeclared.probe.ts 互为负控）",
};
