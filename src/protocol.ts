declare module "@earendil-works/pi-coding-agent" {
	interface BuildSystemPromptOptions {
		sections?: Record<string, string>;
	}
}

export const ONEDEV_PROTOCOL_SECTION = `《OneDev 施工闭环铁律》（动手前必读；全文见 skills/pi-onedev/references/protocols.md）
@scope:app

1. 工单即施工事实唯一锚点 @scope:action:create,update
动手改业务代码前必须先有 OneDev 工单；凡架构方案（ADR）、排障反转铁证、性能压测基准，必须即时用 onedev_comment 沉淀到对应工单。只停留在对话里的推演，生命周期为 0。
2. 子母工单拓扑 @scope:action:create,claim
大型任务必建父工单，并行 Lane 必拆子工单（Spec 1 直挂 parentRef）；认领必须用 onedev_issue(action:"claim")，防多 Agent 抢占踩踏。
3. 地图守护 @scope:action:close
严禁误关主地图（判据 = Type 字段含 map，标题不参与）；批量关单连带关掉父地图时，系统自动复活维持 Open。
4. 关单前必读：独立 Reviewer 闭环 @scope:action:close（详见全文第 4 条）
未出具 fresh reviewer 的 VERDICT: PASS 严禁关单；FAIL 携缺陷清单进入「施工-审核」循环。本行只作指针，正文见全文与 SKILL「规矩在哪」。`;
