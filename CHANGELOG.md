# 更新日志 · Changelog

## 1.1.0 · 2026-12-16

本版面向 Apple Silicon（arm64）Mac，需要 macOS 13 或更高版本。

### 新增

- 用 `⌥⌘S` 立即创建版本，或按文档独立定时备份。用 `⌃⌘H` 浏览历史，切换渲染和 Markdown 源码预览。恢复前自动保留当前正文，恢复后按 `⌘S` 才写回原文件。
- 本地文档和草稿使用独立的 Markdown 快照。SSH 文档的版本保存在对应服务器，默认目录为 `~/Desktop/CODEX/7note/backup/`。快照保留正文与图片链接，不含图片文件。
- SSH 工作区监测所有已打开的远程文档。当前标签提示是否重新载入，后台标签标记外部修改和编辑冲突。支持远程图片独立刷新、意外断线重连和单独的 SSH 设置页。

### 修复

- SSH 保存保留文件权限，并检查同一秒内的内容变化。开启 SSH 备份后，冲突覆盖前保留服务器原文，重新载入前保留未保存的修改。保护性备份失败时停止操作。
- 各标签在渲染与源码模式中独立撤销、重做。连续空段落保存为真实换行，兼容旧版自动生成的 `&nbsp;` 占位符。
- 下载、应用内检查更新和更新包校验均使用此仓库的发布产物。构建脚本只生成本地文件，不再替换已安装的应用。

### 升级提示

请先保存编辑中的 SSH 文档并退出旧版。远程会话在 Mac 上只记录连接与文件位置等信息，断线期间尚未上传的正文只保留在内存中。首次安装请下载 DMG，之后可在应用内检查更新。

### English

This release requires an Apple Silicon Mac running macOS 13 or later. It adds per-document Markdown snapshots, scheduled backups, and recovery with a pre-restore copy. SSH history stays on the server. Remote tabs report external changes and conflicts, refresh images independently, and reconnect after unexpected disconnects. Saves preserve permissions and detect rapid edits. Undo and redo are isolated by tab, and empty paragraphs use real line breaks.

Save SSH edits before upgrading. Offline edits remain in memory until uploaded. Use the DMG for the first installation, then check for updates in the app.
