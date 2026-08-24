# RETROFIT — 升级到本模板标准

把旧脚手架或手工维护的 pi TS 插件对齐到本模板。推荐直接调用
pi-ts-toolkit 的 `retrofit_ts_extension`（自动识别新旧 manifest、
hash 比对保护你的改动）；本清单供手工操作或理解工具行为。

## 1. package.json 对齐

- `type: "module"`、`engines.node: ">=22"`、`keywords` 含 `pi-package`；
- `exports: {".": "./dist/index.js"}` 与 `pi.extensions: ["./dist"]` 一致；
- `pi.skills: ["./skills"]` 随包注册技能；
- `@sinclair/typebox`→改用 `typebox` 且只放 devDependencies；
- `@earendil-works/pi-coding-agent` peer+dev 双落（`>=0.78.1 <1`）；
- devDeps 必含：biome ^1.9、typescript ^5.7、vitest、@types/node ^22、
  husky ^9、knip ^6、dpdm ^3。

## 2. registerTool 形态勘误（重要）

旧模板的两参形态已过时。安装的 pi-coding-agent 0.79.x 为单参：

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

## 6. Manifest 与安全语义

- 新 manifest：`.pi-ts-toolkit-manifest.json`，判别键 `"toolkit": "pi-ts-toolkit"`；
- 发现旧 `.pi-extension-toolkit-manifest.json` 时按其 files hash 作为
  用户改动基线升级，旧文件原样保留只读归档；
- 你改过的文件（当前 hash ≠ 记录 hash）默认跳过并报告 conflict；
  确认覆盖时传 `force:true`——先备份到 `.pi-ts-toolkit-backup-<ts>/` 再写。
