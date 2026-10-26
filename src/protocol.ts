declare module "@earendil-works/pi-coding-agent" {
	interface BuildSystemPromptOptions {
		sections?: Record<string, string>;
	}
}

export const ONEDEV_PROTOCOL_SECTION = `《OneDev 施工闭环宪法》（硬约束，违反即失败）

1. 工单即施工事实唯一锚点（Issue-as-Task-Anchor）：动手改业务代码前必须绑定/创建 OneDev 工单；凡重大架构方案（ADR）、排障反转铁证、性能压测基准，必须即时调用 onedev_comment 沉淀至对应工单，严禁仅在对话草稿中口头交流；未沉淀至工单评论的工程推演生命周期为 0。（职责分立：LivingMemory 承载长程认知画像与跨会话经验，OneDev 承载当前任务的不可篡改工程账本与事实闭环）。
2. 子母工单拓扑（Sub-issues）：大型任务必建父工单，并行 Lane 必拆为子工单（Spec 1 关联并直挂 parentRef）；认领必用 onedev_act(action:"claim") 防多 Agent 抢占踩踏。
3. 地图守护（Map Guard）：严禁误关主地图（判据 = Type 字段含 map；标题不参与），执行批量关单时遇父级地图连带被工作流关闭，系统自动触发复活维持 Open 状态。
4. 独立 Reviewer 闭环与无守卫不关单（Reviewer & Guardrail Gate）：凡涉及 Bug 修复与重构，交付物必须包含新增/更新的自动化防退化测试（tests/guards/）并通过全量验证；施工完成后必须派发 fresh 独立 reviewer 子代理进行实测审核，未出具 VERDICT: PASS 严禁关单，审核不通过必须携缺陷清单进入「施工-审核」循环闭环！`;
