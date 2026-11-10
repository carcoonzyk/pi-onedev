/**
 * /onedev-doctor 的报告形状（pi-onedev#176；决议 #170 §3）。
 *
 * 这里只有**数据形状**：检查项、总分三态、汇总。渲染与采集都不在这里，
 * 因为"文本与 JSON 同源"的前提是**先有一份结构化报告**（决议 #170 §3/§4）。
 */
export type ItemStatus = "PASS" | "WARN" | "FAIL" | "NOT_RUN";

/** 总分三态（决议 #170 §3）：全链通过 / 部分受限且范围明确 / 基本认证读取无法完成。 */
export type Verdict = "HEALTHY" | "DEGRADED" | "UNHEALTHY";

/** 判定"默认账号能否完成基本认证读取"的那一项：总分 UNHEALTHY 的唯一锚点。 */
export const BASIC_READ_ITEM_ID = "upstream.me";

export interface DoctorItem {
	/** 稳定 id（文本与 JSON 必须逐项相等；测试按 id 对账）。 */
	id: string;
	status: ItemStatus;
	detail: string;
	/** 可执行指引（PASS 时为空串）。 */
	hint: string;
}

export interface DoctorSummary {
	verdict: Verdict;
	total: number;
	pass: number;
	warn: number;
	fail: number;
	notRun: number;
}

export interface DoctorReport {
	generatedAt: string;
	/** 本次检查的账号（配置解析失败时为空串——不编造名字）。 */
	account: string;
	server: string;
	configPath: string;
	/** true = 本次 doctor 按标准 JIT 路径启动了 daemon（必须显著标注）。 */
	daemonStartedByDoctor: boolean;
	items: DoctorItem[];
	/** 报告级注明（例如 protocolViolations 的口径提醒）；文本与 JSON 同源。 */
	notes: string[];
	summary: DoctorSummary;
}

/**
 * 本次 doctor 的 `me` 探针（pi-onedev#176 轮 2 / W-2）。
 *
 * 为什么必须结构化带上它：探针走的是**共享 daemon 会话**，因此它自己会写会话账本
 * （`lastAuth` / me 缓存）。报告读那本账时若不标注取样来源，长跑 daemon 上会出现
 * "doctor 报告最近认证失败，而那条失败正是本次 doctor 造成的"——自证其罪。
 */
export interface ProbeFact {
	/** 探针是否真的发出（配置/daemon 前置失败时为 false）。 */
	ran: boolean;
	/** 探针是否成功（`ran && 无结构化错误`）。 */
	ok: boolean;
	/** 失败时的病因码（与 `err.cause.code` 同源；不解析文案）。 */
	code?: string;
}

/** 采集阶段的原始项（未经脱敏、未计汇总）：只有 buildReport 能把它变成 DoctorReport。 */
export interface RawItem {
	id: string;
	status: ItemStatus;
	detail: string;
	hint?: string;
}

export interface RawReport {
	generatedAt: string;
	account: string;
	server: string;
	configPath: string;
	daemonStartedByDoctor: boolean;
	items: RawItem[];
	notes: string[];
}
