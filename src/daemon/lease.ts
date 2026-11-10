/**
 * 闲置租约（pi-onedev#173；决议 #166 §4）。
 *
 * 语义（三条都是**负面**要求，容易做反）：
 *  1. 只在"没有客户端连接 **且** 没有进行中请求"时才计时退出 —— 不是"距上次 HTTP 请求"。
 *  2. 客户端断开 / 会话失效 / **状态查询**都不续租：一次只读 status 的访问不得把 daemon 的
 *     寿命重新拉长。实现方式是"回到空闲时，只有本轮真的发生过**工作**才重置空闲起点"。
 *  3. 一个客户端长期连着但不发请求 ⇒ 不退出（有客户端就不算闲置）。
 *
 * 纯状态机（注入 now），不碰 socket、不碰定时器：判据可被逐条钉住，daemon 只负责按 tick 调用。
 */
export interface LeaseSnapshot {
	connections: number;
	activeRequests: number;
	idleSince: number | null;
	idleMs: number;
	lastWorkAt: number;
}

export class IdleLease {
	private connections = 0;
	private activeRequests = 0;
	private idleSince: number;
	private savedIdleSince: number;
	private workSeen = false;
	private lastWorkAt = 0;

	constructor(
		private readonly idleMs: number,
		private readonly now: () => number = Date.now
	) {
		const start = now();
		this.idleSince = start;
		this.savedIdleSince = start;
	}

	private get busy(): boolean {
		return this.connections > 0 || this.activeRequests > 0;
	}

	noteConnections(n: number): void {
		if (n === this.connections) return;
		const wasBusy = this.busy;
		this.connections = Math.max(0, n);
		this.transition(wasBusy);
	}

	noteActiveRequests(n: number): void {
		if (n === this.activeRequests) return;
		const wasBusy = this.busy;
		this.activeRequests = Math.max(0, n);
		this.transition(wasBusy);
	}

	/** 一次**续租**活动（me / request / invalidate）：status/describe 不算。 */
	noteWork(): void {
		this.workSeen = true;
		this.lastWorkAt = this.now();
	}

	private transition(wasBusy: boolean): void {
		const nowBusy = this.busy;
		if (!wasBusy && nowBusy) {
			// 进入忙态：记住"上一次空闲起点"，以便只读访问离开时能原样恢复（不续租）。
			if (this.idleSince !== null) this.savedIdleSince = this.idleSince;
			this.idleSince = Number.NaN;
			this.workSeen = false;
			return;
		}
		if (wasBusy && !nowBusy) {
			// 回到空闲：本轮做过工作才重置；否则恢复原起点（状态查询不续租）。
			this.idleSince = this.workSeen ? this.now() : this.savedIdleSince;
			this.savedIdleSince = this.idleSince;
			this.workSeen = false;
		}
	}

	shouldExit(): boolean {
		if (this.busy) return false;
		if (Number.isNaN(this.idleSince)) return false;
		return this.now() - this.idleSince >= this.idleMs;
	}

	snapshot(): LeaseSnapshot {
		return {
			connections: this.connections,
			activeRequests: this.activeRequests,
			idleSince: Number.isNaN(this.idleSince) ? null : this.idleSince,
			idleMs: this.idleMs,
			lastWorkAt: this.lastWorkAt,
		};
	}
}
