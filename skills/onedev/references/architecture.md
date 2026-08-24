# pi-onedev 架构速览（L2 深读层）

> L1 入口见 [../SKILL.md](../SKILL.md)；本层只讲结构与数据流，不重复用法。

## 结构

```text
src/index.ts        register(api) 接线：工具注册面（label 必填、TextResult 返回形状）
src/tools/          领域逻辑：纯函数优先，便于单测
docs/agents/        agent 操作手册（懒加载 L3 层）
skills/onedev/    技能入口与深读分层
```

## 数据流

1. pi 加载扩展 → 调用 `register(api)`；
2. 模型发起工具调用 → SDK 按 TypeBox 参数 schema 校验 → 进入 `execute`；
3. `execute` 返回 TextResult：`{content:[{type:"text",text}],details}`。

## 扩展点

- 新工具：照 index.ts 现有 onedev_* 的单参 `registerTool` 形态扩展；
- 配置类需求：retrofit/create 时选 `--with-config` flavor 获得 config.ts 惯例；
- 多子代理协作：选 `--with-subagent` flavor 获得 run-dir 扫描 helper。
