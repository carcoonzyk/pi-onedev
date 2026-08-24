# onedev — Agent 操作手册（L3 懒加载）

> 本手册供 agent 在需要深入操作本插件时阅读。L1 入口见技能文件
> [skills/onedev/SKILL.md](../../skills/onedev/SKILL.md)。

## 能力总览

| 工具 | 触发场景 | 关键参数 |
| --- | --- | --- |
| onedev_context 等 10 个 | OneDev 身份/项目/议题/评论/认领/链接/PR/构建/搜索/ready | 见 SPEC.md 与各工具 description |

## 操作指引

### 验证插件健康

```bash
cd <项目目录>
npm run gate   # build → check → test 全绿即健康
```

测试中的 toolkit-guard 三断言盯防"包能否被 pi 正确加载"：
dist 可加载、pi.extensions 目标存在、exports 与 extensions 一致。

## 约定

- 工具实现拆到 `src/tools/`，注册面留在 `src/index.ts`；
- 新工具遵循单参 `registerTool({name,label,description,promptSnippet?,parameters,execute})`，
  `label` 必填，返回 TextResult 形状；
- 机密走环境变量，不写入任何文件。

## 故障排查

| 症状 | 处置 |
| --- | --- |
| 加载后工具不出现 | 检查 `package.json` 的 `pi.extensions` 与 `exports` 是否一致；`npm run build` 是否产出了 dist |
| gate 红 | 先看 vitest 输出里 toolkit-guard 三断言哪条失败，按断言语义定位 |
