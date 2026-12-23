# claude-official-latest

`claude-plugins-official` 的全量镜像市场，把每条插件的 `source` 推进到对应上游仓库的最新 commit SHA。

- 市场名：`claude-official-latest`（ZCode 禁止个人市场占用 `claude-plugins-official`，所以改名）
- 托管：GitHub 仓库 `SunshineR04/claude-official-latest-marketplace`
- 同步：GitHub Actions 每天 UTC 03:23（北京时间 11:23）自动运行 `sync.mjs` 并提交更新的 `marketplace.json`，也可手动触发 `workflow_dispatch`
- 来源：每次同步读取 `anthropics/claude-plugins-official` 最新 `.claude-plugin/marketplace.json`
- 排除：`xcode`（`command` 源，ZCode 不支持且仅 macOS 可用）
- 版本识别：清单条目不写 `version`，只写最新 `source.sha`；ZCode 4.2 通过比较 SHA 判断是否有更新
- 校验：前进到新 SHA 前检查该 SHA 下 `.claude-plugin/plugin.json` 是否存在；不存在则回退到上游原 pin（记录在 `sync-report.json`）

## 在 ZCode 中使用

ZCode 已添加市场源：GitHub `SunshineR04/claude-official-latest-marketplace`。

每周只需在 ZCode 插件市场点「刷新」：会从本 GitHub 仓库拉取最新 `marketplace.json`，已有新提交的插件会显示“可更新”。

## 本地手动同步（可选）

如果不想等每日 Action，可以在本地运行：

```powershell
node sync.mjs
git add marketplace.json sync-report.json .claude-plugin/marketplace.json
git commit -m "chore: manual sync"
git push
```

或只检查不写入：`node sync.mjs --check`。

## 首次切换

1. 打开插件市场 → 「个人」分段，找到 `claude-official-latest`。
2. 停用旧 `claude-plugins-official` 中的同名插件（先停用而不是卸载，避免丢数据）。
3. 从 `claude-official-latest` 安装同名插件。

## 注意

- 上游 main 可能包含 ZCode 不兼容的改动；`sync-report.json` 记录每次 pin 变更与校验回退。
- 有 4 个插件因最新 HEAD 下没有 `.claude-plugin/plugin.json` 会保留上游原 pin：`crowdsec`、`dash0`、`grafana-assistant`、`teamcity-cli`。