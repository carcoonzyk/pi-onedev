# RETROFIT — 升级到本模板标准

把旧脚手架或手工维护的 pi TS 插件对齐到本模板。推荐直接调用
pi-ts-toolkit 的 `ts_extension(action: "retrofit", ...)`（自动识别新旧 manifest、
hash 比对保护你的改动）；本清单供手工操作或理解工具行为。

## 1. package.json 对齐

- `type: "module"`、`engines.node: ">=22"`、`keywords` 含 `pi-package`；
- `exports: {".": "./dist/index.js"}` 与 `pi.extensions: ["./dist"]` 一致；
- `pi.skills: ["./skills"]` 仅当 skills/ 存在且插件有可调用面
  （registerTool / registerCommand）时保留；否则 retrofit 会自动剥离，
  防止悬空声明（#20）。本插件不需要技能包时，用
  `ts_extension({ action: "retrofit", targetDir: ".", skills: false })` 显式关闭：
  不生成 skills/，并剥离该声明（#38）；此后各轮 retrofit 都不会把它补回来；
- `typebox`→改用 `typebox` 且只放 devDependencies；
- `@earendil-works/pi-coding-agent` peer+dev 双落（peer `>=0.99.2 <2.0.0`，
  dev **`^1.6.0`**——基准随宿主前移、不随宿主回退）；
- devDeps 必含：biome ^1.9、typescript ^5.7、vitest、@types/node ^22、
  husky ^9、knip ^6、dpdm ^3。

## 2. registerTool 形态勘误（重要）

旧模板的两参形态已过时。当前基准（pi-coding-agent 1.0.x）为单参：

```ts
api.registerTool({
 name: "my_tool",
 label: "My Tool", // 必填
 description: "…",
 promptSnippet: "…", // 选填
 parameters: Type.Object({ /* … */ }),
 async execute(toolCallId, params, signal, onUpdate, ctx) {
  return { content: [{ type: "text", text: "…" }], details: undefined };
 },
});
```

返回形状必须是 TextResult：`{content:[{type:"text",text}],details}`。

## 3. biome.json

schema 用完整路径 `https://biomejs.dev/schemas/latest/schema.json`
（裸域名会静默失效）。

## 4. Husky v9 pre-commit

```sh
npx biome check --write .
git add -A
npx tsc --noEmit
```

`prepare` 脚本用 `"prepare": "husky"`（v9 不再是 husky install）。
biome 改完文件必须 `git add -A`，否则提交内容不含格式修复。

## 5. 门禁阶梯与 CI

scripts 固定为 build / check / test / check:deep / gate / prepare；
`.github/workflows/ci.yml` 跑 `npm run gate`，release.yml 见模板
（tag↔版本一致性校验 + `npm publish --provenance`，node 22，id-token write）。

> 双版本类型矩阵（`check:version-matrix`）、隔离运行时冒烟（`check:runtime-smoke`）
> 与出厂即绿（`check:template-scaffold`）目前**只在 pi-ts-toolkit 仓内**，模板不
> 随包分发——它们需要 `scripts/version-probe/*` 探针且每次要拉两个版本的依赖，对下游
> 插件是不成比例的开销。下游插件按各自迁移票的验收方式验证即可；若需自行接入，
> 脚本见 [pi-ts-toolkit `scripts/`](https://www.onedev.test/pi-ts-toolkit)。
>
> ⚠️ 模板**不得**携带自己不消费的 devDep：`knip` 会判 unused dependency，使新建插件
> `npm run gate` 出厂即红（[pi-ts-toolkit#25](https://www.onedev.test/pi-ts-toolkit/issues/25)
> BLOCKER 1）。加依赖前先确认 `template/src` 真的 import 它。

## 6. Manifest 与安全语义

- 新 manifest：`.pi-ts-toolkit-manifest.json`，判别键 `"toolkit": "pi-ts-toolkit"`；
- 发现旧 `.pi-extension-toolkit-manifest.json` 时按其 files hash 作为
  用户改动基线升级，旧文件原样保留只读归档；
- 你改过的文件（当前 hash ≠ 记录 hash）默认跳过并报告 conflict；
  确认覆盖时传 `force:true`——先备份到 `.pi-ts-toolkit-backup-<ts>/` 再写；
- 你删除的模板文件进墓碑（manifest `tombs` 字段），后续升级一律不复活；
  手工重建同名文件即自动出清（#16/#20）。

### ⚠️ 手工改 manifest 的 `files[].hash` 会摧毁 retrofit 的覆盖保护

retrofit 判「基线一致（pristine）」的**唯一**证据就是 manifest 里那行 hash。一旦你把它
刷成**当前磁盘内容**（例如为了让 verify 不再报 files-hash 漂移），pristine 就再也不代表
「你没改过」——非 dryRun 的 retrofit 会拿模板骨架**覆盖你的真实源码**（实测：gate 脚本被毁、
devDependency 消失、import 指向不存在的文件）。

因为「真基线 hash」与「刷新后的内容 hash」在本地信息下不可区分，工具无法事后识别，
所以刷新必须是**显式操作**：

- 要重锚基线，传 `refreshBaseline:true` —— 把跟踪集对齐到磁盘当前内容，并在 manifest 盖
  `baselineRefreshedAt`。它**零模板写入**、不会纳管你随手放的文件；
- 此后受保护文件**须 `force:true`** 才覆盖（force 仍先备份到 `.pi-ts-toolkit-backup-<ts>/`）；
- 若 manifest 尚未带该字段，但 retrofit 报告出现「**基线未自证**」告警（你刷新过 hash），
  请改用 `refreshBaseline:true` 重锚，或显式 `force:true`；
- 该字段由 retrofit 粘性保留（后续升级不会惄惄摘除闸门）。
