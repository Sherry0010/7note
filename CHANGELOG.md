# 更新日志 · Changelog

## 1.1.2 · 2026-12-19

### 升级方法

- **从 1.1.0 升级**请先保存文档，尤其是 SSH 修改，然后正常退出。旧版更新器可能卡在退出阶段。请下载本页 DMG，将 `7note.app` 拖到「应用程序」并选择「替换」，推出镜像后从「应用程序」启动。
- **从 1.1.1 升级**可在「应用程序」中打开 7note，选择「7note → 检查更新… → 立即更新并重启」。请在退出提示中处理未保存的修改。

### 应用与更新

- 继续使用原有的应用标识、文档设置和本地历史。构建产物放入不参与索引的目录，更新时的回退副本不再使用 `.app` 后缀。已有副本不会被自动删除。
- 关闭最后一个窗口后也可从菜单检查更新。更新清单不可用时尝试通过 GitHub 的发布附件和 SHA-256 校验值更新。若无法验证或运行的是不能原位更新的副本，会显示手动升级指引。
- 检查或安装失败时在当前面板显示原因，可直接重试。更新重启仍会确认未保存的修改，取消后可重新发起更新。

### English

**Upgrading from 1.1.0** requires a one-time manual upgrade because the old updater can hang during quit. Save your work, including SSH changes, quit 7note and use the DMG to replace the app in Applications. Eject the disk image before launching. **From 1.1.1**, use Check for Updates in the installed app.

Version 1.1.2 keeps the existing app identity and data. It reduces duplicate app entries, checks for updates even with no open window, and can verify downloads using GitHub release digests when the feed is unavailable. Failed or cancelled updates can be retried.

## 1.1.1 · 2026-12-17

### 保存与图片

- Markdown 原位保存。新粘贴或拖入的图片按需写入同级 `文件名.assets/`，另存为只写 Markdown。整理图片默认复制，剪切前后检查列表、引用式图片及普通链接，保留仍被当前文档链接使用的原图。
- 关闭标签、窗口和退出时统一提示未保存的修改。退出时汇总多个窗口，备份和会话写入不影响保存确认。草稿拖到新窗口时同步更新恢复记录。
- 修复图片引用在文末时撤销截断链接的问题。代码块会阻止文件和富文本图片插入。改进跨标签图片保存、带链接的图片、公式链接和 Markdown 转义。

### 外部修改与 SSH

- 本地和 SSH 共用外部修改提示，支持在没有未保存修改时自动重新载入，默认关闭。写入前复核文件变化，冲突只暂停相关文档的自动写回。
- SSH 标签绑定已核验的服务器身份。旧 SSH 快照保留在 Mac 上，不再自动迁移。修复首次备份重试可能挤掉较新内容的问题，并改进跨窗口设置同步和关闭期间的备份目录检查。

### 导出与更新

- Word 导出改进嵌套数学样式、定界符、图片列表和待办勾选。Word 和 PDF 进一步检查损坏的 JPEG 和 PNG，避免并发导出覆盖同一目标。
- 应用内更新会核对 HTTPS、SHA-256、版本、架构、主程序、资源及签名完整性。若等待退出时原应用已被替换，停止安装。新版编辑器就绪后才移除旧版，超时保留副本。

### 升级提示

请先保存所有修改，尤其是尚未上传的 SSH 文档，再退出旧版。快照不备份图片文件。整理图片建议先复制，确认其他文档和历史版本无需原图后再剪切。

### English

Save Markdown in place, organize images separately and review unsaved changes across windows before quitting. This release protects trailing image links during undo, keeps images out of code blocks and preserves links around equations. It improves SSH backup ordering and settings across windows, checks image integrity during Word and PDF export and keeps the previous app until the updated editor is ready.

Save any outstanding SSH edits before upgrading. Snapshots exclude image files. Copy images first if other notes or past versions still use them.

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
