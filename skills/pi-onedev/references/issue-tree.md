# OneDev 子母工单与 DAG 拓扑建模指南

> 本指南供 Agent 在规划复杂需求、设计父子任务树与前沿推进时按需查阅。

---

## 一、 OneDev 关系网络规范

| 规范 Spec | 名称 | 拓扑性质 | 语义与用途 |
|---|---|---|---|
| **Spec 1** | **Sub Issues** / Parent Issue | 1:N 层级树 | **子母工单**：source = 父工单，target = 子工单。用于大任务分解为多个执行子任务。 |
| **Spec 2** | **Related** | N:N 对称网 | **关联关系**：非阻塞、对称关联。用于“参见”、“延伸讨论”等无依赖关系。 |
| **Spec 3** | **Blocks** | N:N 有向图 | **阻塞依赖**：有向入边阻断（incoming-only）。source = 阻碍者（blocker），target = 被阻碍者（blocked）。 |

---

## 二、 子母工单实战纪律

### 1. 一步直挂（parentRef）
创建子工单时，严禁使用传统的“先建单、后连线”两阶段操作，直接在创建时传入 `parentRef`：
```json
{
  "action": "create",
  "project": "my-project",
  "title": "Lane-1: 核心模块重构",
  "parentRef": "my-project#10"
}
```
底层将原子性完成工单创建，并自动挂载 Spec 1 父子关联。

### 2. 批量派生（subIssues）
当规划一个大型需求时，可一步派生整批子任务：
```json
{
  "action": "create",
  "project": "my-project",
  "title": "重构总工单",
  "subIssues": [
    { "title": "Lane-1: 数据模型升级" },
    { "title": "Lane-2: 接口聚合适配" },
    { "title": "Lane-3: 测试门禁补齐" }
  ]
}
```

### 3. 全景树状展开（tree: true）
在读取父任务时传入 `tree: true`，获取整棵递归展开的子母工单完成度：
```json
{
  "action": "get",
  "ref": "my-project#10",
  "tree": true
}
```

---

## 三、 阻塞依赖（Blocks）与就绪前沿（Frontier）

1. **方向性约定**：
   - **blocker 恒置 source，blocked 恒置 target**；
   - 只有当目标工单处于 target 侧，且其 source 侧的邻居未关闭时，目标工单才被视作“被阻塞”。
2. **前沿探针（onedev_frontier）**：
   - `mapRef` 把前沿锚定到**某一张地图**（`onedev_frontier({mapRef:"pi-onedev#84"})`）；省略则按整项目扫描；
   - 自动排除已关闭工单、已被认领工单（服务端 query 判定）；
   - 自动排除所有被 open 入边邻居阻塞的工单（服务端谓词 `not (any "Blocked By" matching ("State" is not "Closed"))`；恒开，无需传参）；
   - 自动排除 Wayfinder Map 主工单与有未完成 Sub Issues 的父工单；
   - 仅返回无阻塞依赖、可立即动手开工的**叶子工单（Frontier Leaf Issues）**；
   - **全部判据下推为一条 query：恒 1 次 HTTP**（per-candidate `/links`、`/issues/{id}`、`/fields` 三趟跟单均已删除）。
