# OneDev Codemode 沙箱批量编排配方

> 本配方供 Agent 在使用 `codemode` 运行复杂流水线与多工单批处理时快速复用。

---

## 配方一：一键拆解子母任务树（Decompose）

在单回合内为当前父工单派生整批子单，并自动打好 Spec 1 关联：

```javascript
// 在 codemode 工具中执行
const subTasks = [
  { title: "Lane-1: 数据模型升级", description: "调整 schema 并生成迁移" },
  { title: "Lane-2: 业务逻辑重构", description: "实现小模块解耦" },
  { title: "Lane-3: 守卫测试补齐", description: "编写防退化守卫用例" }
];

const result = await tools.onedev_issue({
  action: "create",
  project: "my-project",
  title: "父任务：重构总揽",
  subIssues: subTasks
});

console.log("子单创建完成：", result);
```

---

## 配方二：全景回读子母工单完成度（Tree View）

递归扫描父工单下的全部子任务，输出当前完成度与阻塞状态：

```javascript
const tree = await tools.onedev_issue({
  action: "get",
  ref: "my-project#10",
  tree: true
});

console.log("工单树状态：", tree);
```

---

## 配方三：安全批量关单与留痕（Close with Map Guard）

批量关闭所有已完成的子工单，带 Map Guard 自动防误关父地图：

```javascript
const closeResult = await tools.onedev_issue({
  action: "close",
  refs: ["my-project#11", "my-project#12"],
  comment: "门禁测试全绿，通过独立 Reviewer 审核合入"
});

console.log("关单结果：", closeResult);
```

---

## 配方四：工单域写入用 onedev_issue，平台运维用 onedev_act

工单域的认领与关系边住在工单工具里（pi-onedev#213 回并：同实体、同信封、一条路径）；运维聚合
（PR / 构建 / 迭代 / 附件 / 审计 / 工时 / 自省）住在 onedev_act。

```javascript
// 认领工单（防竞争：check → set → 回读校验）
await tools.onedev_issue({
  action: "claim",
  ref: "my-project#13"
});

// 建立阻塞依赖（Spec 3，blocker 恒置 source）
await tools.onedev_issue({
  action: "link",
  linkAction: "add",
  source: "my-project#12",
  target: "my-project#13",
  specId: 3
});
```

平台运维面（PR / 构建 / 迭代 / 附件 / 审计 / 工时 / 自省）仍在 `onedev_act`：

```javascript
await tools.onedev_act({
  action: "builds",
  limit: 10
});
```
