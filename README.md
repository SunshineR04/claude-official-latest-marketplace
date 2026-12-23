# claude-official-latest

`claude-plugins-official` 的本地全量镜像市场，把每条插件的 `source` 推进到对应上游仓库的最新 commit SHA。

- 市场名：`claude-official-latest`（ZCode 禁止个人市场占用 `claude-plugins-official`，所以改名）
- 来源：每次同步直接读取 `anthropics/claude-plugins-official` 最新 `.claude-plugin/marketplace.json`
- 排除：`xcode`（`command` 源，ZCode 不支持且仅 macOS 可用）
- 版本识别：镜像清单不写 `version`，只写最新的 `source.sha`；ZCode 4.2 通过比较 SHA 判断是否有更新（会显示“可更新”）
- 校验：每条前进到新 SHA 前会检查该 SHA 下 `.claude-plugin/plugin.json` 是否存在；不存在则回退到上游原 pin（记录在 `sync-report.json`）

## 日常使用

每周想做一次更新检查时，双击 `C:\Users\Administrator\.zcode\claude-official-latest\sync.cmd`（或运行）：

```powershell
node C:\Users\Administrator\.zcode\claude-official-latest\sync.mjs
```

然后打开 ZCode 插件市场 → 刷新（或市场源面板里刷新 `claude-official-latest`），有真实更新的插件会出现“可更新”。

只检查不写入：

```powershell
node C:\Users\Administrator\.zcode\claude-official-latest\sync.mjs --check
```

## 首次切换

1. 在插件市场刷新，确认「个人」分段出现 `claude-official-latest`。
2. 停用旧 `claude-plugins-official` 中的同名插件（如 `context7@claude-plugins-official`）。
3. 从 `claude-official-latest` 安装同名插件。

## 注意

- 该市场不会自动刷新：ZCode 的“刷新”只是重新读取本目录的 `marketplace.json`，必须先运行 `sync.mjs` 才能拿到新的 SHA。
- 个人来源不会自动拉取，同步脚本也不会自动运行。
- 上游 main 可能包含 ZCode 不兼容的改动，升级后请验证；可在 `sync-report.json` 中查看每次变更。
