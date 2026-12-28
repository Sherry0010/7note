# 更新日志 · Changelog

## 1.1.5 · 2026-12-28

- 修复 SSH 重连后部分图片只显示问号的问题。图片分批加载，失败时自动重试。也可以点击 SSH 侧栏的刷新按钮重试，保留未保存的文字、选区和撤销记录。
- 在正文、公式编辑框和版本历史中，长公式的编号随公式横向滚动，不再遮挡内容。短公式仍居中，编号靠右。
- 改善渲染模式下鼠标拖选文字的响应，修复标题首字被折叠按钮遮挡的问题。超长文档从文首快速跳到末尾后，立即反向跨段拖选仍可能短暂停顿。
- 查找框可以独立撤销和重做，避免切换笔记后在查找框中撤销时误改正文。

### English

- Fixed images appearing as question marks after SSH reconnects. 7note loads images in small batches and retries failed requests. You can also click Refresh in the SSH sidebar without losing unsaved text, your selection or undo history.
- Equation numbers scroll with long equations in the editor, live preview and version history. Short equations stay centered with their numbers on the right.
- Improved mouse selection in the rendered editor and made the first character of headings easier to select. In very long notes, dragging backward across paragraphs immediately after jumping from the top to the end can still pause briefly.
- Find now has its own undo and redo history so undoing a search after switching notes leaves the document intact.

## 1.1.4 · 2026-12-19

- 修复渲染模式下粘贴或编辑有序列表时可能丢失代码块的问题。反复保存、关闭和重开文档时，列表中的多段正文保留原有缩进和空行。
- 空文字链接和文字只有空格的链接在渲染模式下显示为 `↗`。保存时保留链接原文，包括地址、锚点和标题。
- 在同一磁盘上移动或重命名本地文档后，从新位置打开即可查看原有版本。旧文件名被复用时，两份文档的历史分开保留。仍指向旧位置的窗口会提示重新打开文档。
- 粘贴图片后，即使已在保存前创建版本，图片写入文件后的相对路径也会进入下一次定时或关闭备份。已有版本保持原样，图片文件仍需单独保管。

### English

- Fixed missing code blocks when pasting or editing numbered lists in the rendered editor. Paragraphs inside list items keep their indentation and blank lines across repeated saves and reopens.
- Links with empty or whitespace-only labels appear as `↗`. Saving preserves their original Markdown, including the destination, fragment and title.
- Reopen a local note after renaming or moving it on the same volume to see its history. Reusing a filename keeps the two histories separate. Windows still pointing to the old path prompt you to reopen the note.
- After you save a pasted image to disk, the next scheduled or on-close backup records its relative path, even if you took a snapshot before saving. Earlier versions stay intact. Keep image files separately.

## 1.1.3 · 2026-12-19

- 表格数据列超出表头时提示查看源码。编辑其他段落不再丢失多余的列。行内 Markdown 粘贴保留所在段落，普通 Windows 文档保留 CRLF 换行。
- 本地文件不支持安全替换时提示另存。遇到保存冲突时保留回滚过程中出现的外部修改。旧版会话升级时保留原窗口的草稿。
- 久未编辑的文档重新备份原稿。本地首次备份失败后可以重试，SSH 补备受限时保留失败提示。无法进入的远程目录不再显示其他位置的文件。
- 修复长文源码跳转、查找栏遮挡表格按钮、章节折叠和标签定位。修复弹窗期间访达打开请求丢失，以及关闭最后一个窗口后部分菜单失效的问题。
- 正确排版 HTML 上下标。中文加粗叠加下划线、文字颜色或高亮后，重新打开仍保留格式。
- 区分金额与公式，保留紧邻数字的行内公式和标题中的公式。公式编辑框跟随正文滚动，行内输入含换行时保留输入并提示修改。
- 任务列表中的普通列表保留编号或项目符号，子任务独立显示完成状态。图片支持百分比和相对字号宽度，新增表格行继承列对齐。
- 图片缩放中切换标签或视图会取消拖动。单击缩放柄或拖回起点保留原尺寸。粘贴图文时保留文字、格式和图片顺序。
- 折叠章节时将受影响的光标或选区收回到可见标题。设置、SSH 和更新弹窗隔离正文操作，输入框可独立撤销。
- 撤销回载入状态时保留原文，避免将方括号正文误读为公式。可能丢失批注、脚注或 YAML 的粘贴会转到源码模式。
- 草稿暂存失败时提示并重试。源码待办和插表使用当前选区。查找支持跨格式匹配，编辑后同步更新计数。
- SSH 历史目录无法完整列出时停止清理共享快照。主机配置读写失败会提示，避免覆盖已有配置。精简主机和目录列表查询。
- 保存、切换和关闭前先处理公式输入。连续保存会记住最后一次请求的内容。
- 源码模式支持多行缩进和反缩进，大纲识别六级标题，跳过围栏代码并按文本框中的实际位置跳转。
- 快照保留代码和正文里的图片地址示例。预览和整理图片时正确处理查询参数、片段和经过编码的文件名。
- SSH 侧栏可新建 Markdown 文件。首次备份中断后其他文档可继续备份，查询空历史不创建目录。
- SSH 写回会校验实际换下的文件。服务器需支持 Python `ctypes` 和原子交换，缺少支持时停止覆盖。

### English

- The editor warns about table rows with extra cells and preserves them when you edit other paragraphs. Inline Markdown pastes stay in the current paragraph. Windows notes retain CRLF line endings.
- Local saves offer Save As when safe replacement is unavailable. Recovery files preserve competing writes during rollback. Upgrading a legacy session keeps drafts in the original window.
- Reopening an old note protects the original even if an earlier backup has expired. Failed local snapshots can be retried. SSH reports retention failures and stops listing files when the requested directory is inaccessible.
- Fixed navigation in long source files, overlapping Find and table controls, folded sections and tab visibility. Finder requests survive conflict dialogs. Menu commands can reopen the editor after the last window closes.
- HTML superscripts and subscripts render in place. Bold Chinese text retains underlining, color and highlighting when reopened.
- Prices and digits next to inline math no longer interfere with equations. The outline includes formulas. The equation editor stays visible when scrolling and keeps multiline input available for correction.
- Nested lists keep their markers and each task shows its own completion state. Images respect percentage and font-relative widths. New table rows inherit column alignment.
- Switching tabs or views cancels image resizing. Clicking a handle or dragging back to the starting point preserves the original size. Pasting mixed content keeps text, formatting and image order.
- Folding a section moves any affected selection to a visible heading. Settings, SSH and update dialogs isolate document commands. Each input field has its own undo history.
- Undoing back to the loaded document preserves its original text. Literal brackets stay text. Pasting switches to Source mode when needed to keep comments, footnotes or YAML.
- Failed draft recovery saves display a warning and retry automatically. Source commands use the current selection. Search spans formatting changes and updates counts during edits.
- SSH history cleanup stops if a version directory cannot be read. Failed host configuration changes preserve the previous file. Listing hosts and files requires fewer system calls.
- Saving, switching tabs and closing a note commit pending equations. Repeated saves keep the last requested revision.
- Source mode indents and unindents multiple lines. Its outline recognizes all six heading levels, excludes fenced code and uses the text area's line endings for navigation.
- Snapshots preserve image URL examples in code and prose. Image preview and organization handle queries, fragments and encoded filenames.
- Create Markdown files from the SSH sidebar. An interrupted first backup no longer blocks other notes. Reading empty history leaves the server directory untouched.
- SSH saves verify the file displaced by the write. They require Python `ctypes` and atomic file exchange and stop if either is unavailable.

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
