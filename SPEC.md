# pi-onedev 实现规格（设计契约 v1）

pi 编码代理的 OneDev 集成扩展（TypeScript）。工具面对标 `pi-gitea-rust` 全家桶，按 OneDev REST API 现实改造。

## 参考资料

- **参考实现（只读）**: `~/Workspace/gitea/github/AI/AGENT/PI/PLUIN/pi-gitea-rust`
  读其 `src/*.rs` 学习工具语义/参数命名/返回结构约定，移植为 TS 语义
- **活实例 Swagger**: `https://www.onedev.test/~api/`（管理员凭据: `<onedev-checkout>/.env` 的 ONEDEV_ADMIN_USER/PASSWORD）
- **行为参考**: github.com/theonedev/tod 源码；docs.onedev.io
- 已核实端点: `/issues` `/issue-comments` `/issue-links` `/projects` `/repositories` `/pulls` `/builds`（认证: HTTP Basic + PAT，Basic 用户名可为任意、密码为 token）

## 认证（v1）

配置文件 `~/.config/pi-onedev/config.json`（权限必须 0600，加载时校验并警告）:

```json
{
  "defaultAccount": "carcoonzyk",
  "accounts": {
    "carcoonzyk": { "server": "https://www.onedev.test", "token": "<PAT>" }
  }
}
```

- env 覆盖: `PI_ONEDEV_TOKEN`(+`PI_ONEDEV_SERVER`) → 合成临时账户 `"env"`
- 预留: `accounts[*].vaultKey`（v2 接 pi-vault-rust；本期遇到则报"v2 未实现"）
- **多账户约定**: 每个工具带可选 `account` 参数；缺省 `defaultAccount`；未知账户名 → 报错并列出可用账户
- token 经 HTTP Basic（密码位）发送

## 工具清单（10 个）

| 工具 | 操作 | 备注 |
| --- | --- | --- |
| onedev_context | whoami/server info | 连通性自检 |
| onedev_projects | list/get/create | |
| onedev_issues | list(filters)/get/create/update/close/reopen | 注意 custom fields 即标签体系 |
| onedev_comments | add/list | |
| onedev_assignees | set/clear | **claim 语义**见下 |
| onedev_links | add/list/remove | parent-child 与 blocking 两类方向需实测确认 |
| onedev_pulls | list/get | |
| onedev_builds | list/get/logs | OneDev 特有，gitea 版无此工具 |
| onedev_search | issue query（OneDev 查询语言） | |
| onedev_ready | **frontier 组合查询** | open + 无未关 blocking 依赖 + 未指派；wayfinder 核心操作 |

## 关键语义

- **认领(claim)**: 先 GET 校验未指派 → 设置 → 回读校验是自己；冲突时返回明确冲突信息（谁在何时占的）
- 写操作尽量幂等友好；错误消息含 HTTP 状态码 + 响应体摘要
- 输出精简：默认只回关键字段（number/title/state/assignee/关键日期），verbose 才全量

## 验收标准

1. `verify_standards` 通过；`npm run build` + tsc strict 零错误
2. 活实例冒烟各一次真实调用成功: context / projects.list / issues.list / ready
3. 单测: config 加载、account 解析、claim 冲突路径（mock HTTP）

## 边界（红线）

- 只写 `PLUIN/pi-onedev/**`，不动其他任何目录
- 不 git push（工作树交付，父代理验收后统一处理）
- webhook 管理 / vault 集成 = v2，本期不做
