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

## 配方四：工单域写入用 onedev_issue，运维/自省按对象分叶

工单域的认领与关系边住在工单工具里（pi-onedev#213 回并：同实体、同信封、一条路径）；运维面按
对象分叶（pi-onedev#214 五面拆出）：PR ⇒ `onedev_pull`、构建 ⇒ `onedev_build`、迭代/项目/工时/审计
⇒ `onedev_plan`、环境自检与契约自省 ⇒ `onedev_meta`、附件 ⇒ `onedev_attach`。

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

运维面按对象直呼（单动作叶**没有** action 开关）：

```javascript
await tools.onedev_build({ limit: 10 });            // 构建列表
await tools.onedev_build({ jobs: { project: "demo/proj" } }); // 列 buildspec 里的 job 名
await tools.onedev_build({                          // 触发构建（JobRunOnCommit；ref 规范化，commit 缺省反查 head）
  trigger: { project: "my-project", ref: "main", job: "test" }
});
await tools.onedev_build({                          // PR merge-preview 构建（JobRunOnPullRequest）
  trigger: { pullRequestId: 12, job: "test" }
});
await tools.onedev_build({ buildId: 42, wait: true, waitTimeoutSec: 300 }); // 阻塞到终态 status 帧
await tools.onedev_build({ buildId: 42, cancel: true });   // 先查 finished：未结束才 DELETE（异步）
await tools.onedev_build({ buildId: 42, rebuild: true });  // POST /job-runs/rebuild（reason 默认 agent rebuild）
await tools.onedev_plan({ action: "iterations" }); // 迭代（多动作叶才有 action）
```
