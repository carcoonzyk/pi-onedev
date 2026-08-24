# pi-onedev

OneDev integration for the Pi coding agent（v1）：context/projects/issues/comments/assignees/links/pulls/builds/search/ready。
由 [pi-ts-toolkit](https://www.onedev.test/pi-ts-toolkit) 模板生成。

## 安装（本地路径包）

把本目录挂进 pi 的 `packages` 列表后重启 pi 即可：

```json
{
 "packages": ["/绝对路径/pi-onedev"]
}
```

## 开发

```bash
npm install
npm run gate        # build → check(biome+tsc+md-links) → test
npm run check:deep  # knip(死代码) + dpdm(循环依赖)
npm run gate && npm run check:deep   # 发布前完整门禁
```

命令阶梯固定为 build / check / test / check:deep / gate / prepare，
与 CI 完全同源（见 `.github/workflows/`）。

## 目录导览

| 路径 | 用途 |
| --- | --- |
| [src/index.ts](src/index.ts) | register(api) 接线；onedev_* 工具注册面 |
| [SPEC.md](SPEC.md) | 工具面规格与验收标准 |
| [test/toolkit-guard.test.ts](test/toolkit-guard.test.ts) | 三断言加载守卫（retrofit 强制恢复集） |
| [skills/onedev/SKILL.md](skills/onedev/SKILL.md) | 技能 L1 入口（≤100 行硬规则） |
| [docs/agents/onedev.md](docs/agents/onedev.md) | agent 操作手册 |

## 升级与迁移

从旧脚手架或手工项目升级到本模板标准：见 [RETROFIT.md](RETROFIT.md)
（或直接调用 pi-ts-toolkit 的 `retrofit_ts_extension` 工具）。

## License

MIT — 见 [LICENSE](LICENSE)。
