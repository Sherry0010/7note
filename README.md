<div align="center">

<img src="docs/assets/logo.svg" width="84" height="84" alt="7note" />

# 7note

**写字，本该如此轻盈。**

一款用 Swift 和 WebKit 构建的 macOS Markdown 编辑器。<br/>
在同一个窗口中编辑本地笔记和 SSH 文档，预览公式，回看历史版本，导出 Word 或 PDF。

<p>
  <a href="https://github.com/Sherry0010/7note/releases/latest">
    <img src="https://img.shields.io/github/v/release/Sherry0010/7note?style=flat-square&color=783065&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/Sherry0010/7note/releases/latest/download/7note-arm64.dmg">
    <img src="https://img.shields.io/github/downloads/Sherry0010/7note/total?style=flat-square&color=2E9E63&label=Downloads" alt="Total Downloads" />
  </a>
  <img src="https://img.shields.io/badge/macOS-13%2B%20arm64-121015?style=flat-square&logo=apple&logoColor=white" alt="macOS 13+ · Apple Silicon" />
  <img src="https://img.shields.io/badge/Architecture-Swift%20%2B%20WKWebView-4B5563?style=flat-square" alt="Swift + WKWebView" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square" alt="GPL-3.0 License" />
  </a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README_EN.md">English</a> · <a href="https://github.com/Sherry0010/7note/releases/latest/download/7note-arm64.dmg">下载最新版 DMG</a> · <a href="https://github.com/Sherry0010/7note/releases">所有版本</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="https://github.com/Sherry0010/7note/pulls">参与贡献</a>
</p>

<br/>

<img src="docs/assets/hero.png" width="92%" alt="7note" />

</div>

## v1.1.5 版本说明

SSH 重连后，7note 会分批加载图片并自动重试失败项，也可以点击 SSH 侧栏的刷新按钮重试。长公式的编号会跟随公式横向滚动。渲染模式下用鼠标拖选文字更流畅，查找框也有了独立的撤销和重做记录。详见[更新日志](CHANGELOG.md)和[最新发布页](https://github.com/Sherry0010/7note/releases/latest)。

## 编辑提示

渲染模式用 `↗` 表示空文字链接，切换到源码模式可查看或修改完整链接。编辑器会尽量保留批注、脚注和 YAML。如果无法确认改动范围，会阻止这次修改并提供切换到源码模式的入口。

表格数据列多于表头时，渲染视图会提示切换到源码查看全部内容。编辑其他段落时会保留这些列。表格单元格里的竖线请写成 `\|`，例如 `$P(A\|B)$`。

粘贴带批注、脚注或 YAML 的 Markdown 时，如果渲染会改变这些标记，7note 会切到源码模式保留原文。按 `⌘Z` 可撤销本次粘贴。源码模式下，待办和插表命令直接使用当前选区。

同时粘贴富文本和图片文件时，7note 会按原顺序插入图文。如果图片文件和文中位置无法一一对应，会保留原选区并提示分开粘贴。拖动图片缩放柄时切换标签或视图会取消本次缩放。

草稿状态栏显示本地暂存结果。暂存失败时会自动重试，重要内容请按 `⌘S` 保存为文件。若 SSH 主机配置读取失败，请先检查 `ssh_hosts.json` 的内容和权限，程序会保留原配置。

- **同一份应用**沿用原有标识与用户数据，减少构建产物、更新回退副本在系统中造成的重复条目。已有的其他副本不会被自动删除。
- **应用内更新**支持在没有窗口时检查更新。若更新清单不可用，会尝试使用 GitHub 发布附件的 SHA-256 校验值。检查或安装失败可直接重试。详见[更新日志](CHANGELOG.md)。

## 下载与安装

本版本适用于运行 **macOS 13 及以上** 的 **Apple Silicon（M 系列芯片）Mac**。

1. 前往[最新发布页](https://github.com/Sherry0010/7note/releases/latest)，下载带版本号的 Apple Silicon 版 DMG。用 `shasum -a 256` 加上文件路径计算校验值，与该版本的 `SHA256SUMS.txt` 对照。
2. **1.1.0 用户请手动升级一次**，旧版内置更新可能卡在退出阶段。先保存所有修改，尤其是 SSH 文档，并退出旧版。打开 DMG，将 `7note.app` 拖入「应用程序」，选择「替换」，推出镜像后从「应用程序」启动。
3. 本版本使用临时签名（ad hoc），未经 Apple 公证。首次启动若提示无法验证开发者，确认来源和校验值后，可在「系统设置 → 隐私与安全性」中为 7note 选择「仍要打开」。
4. **1.1.1 及后续版本**可从已安装的应用选择「7note → 检查更新… → 立即更新并重启」。自动安装需要可写位置、HTTPS 下载地址和有效的 SHA-256 校验值。应用会核对标识、版本、架构和签名完整性，等新编辑器就绪后再清理旧版。无法原位更新时，请从[发布页](https://github.com/Sherry0010/7note/releases/latest)手动下载。

## 保存、关闭与外部修改

- **保存**会原位更新 Markdown。粘贴或拖入的新图片在保存时写到同级的 `文件名.assets/`。已有图片链接、内嵌图片和代码示例保持原样。请在代码块外插入图片。连续粘贴时可以继续编辑，图片按粘贴顺序插入。读取失败会中止正在等待的保存、导出或关闭。
- **安全替换**需要文件所在的磁盘支持原子交换。部分移动盘或网络卷不支持时，请另存为新文件。若保存冲突提示已保留另一份文件，请按提示核对两份内容。
- **另存为**只写 `.md`。跨目录后，相对路径可能失效。选择「文件 → 整理图片目录…」或右键点击本地文件标签，查看来源、目标、图片数量和缺失项。手动选择来源目录后，所有相对图片路径都从该目录查找。默认复制，选择剪切时请核对列出的原图路径，并确认其他文档或历史版本可能失去引用。预览后来源有变化时，需要重新预览。保存后会再解析正文和任务列表中的图片引用，校验通过后才移除未发生变化的原图。
- **关闭和退出**会检查未写回的正文、图片和待确认的历史恢复。备份成功后仍需选择保存、不保存或取消。退出应用时会汇总各窗口，保存中途失败会保留窗口和标签。选择「不保存」后，即使退出中断，该次修改也不会自动写回。再次编辑后会恢复原有的自动保存设置。正常重启后，已放弃的草稿不再打开。
- **外部修改**以橙色 ↻ 标记，点击标记可以再次选择是否载入。设置中「无未保存修改时自动重新载入」默认关闭，本地和 SSH 共用。后台标签等到激活时处理。若两边都有编辑，会出现红色 ⚠ 并暂停该文档自动写回。关闭监听后，保存前仍会核验内容。在 Finder 中移动文件后，从新位置再次打开可以继续编辑。打开符号链接时，可确认打开实际目标。文件已丢失或无法安全替换时，请保留当前标签并另存到新位置。

## 版本历史与恢复

点击顶部时钟图标或按 `⌃⌘H`。选择「创建版本」可填写名称和备注。右侧按日期列出版本，左侧可切换渲染与源码预览。文档选择器也能找到已备份的已关闭草稿。

在同一磁盘上移动或重命名本地文件后，从新位置打开即可查看原有版本。目标位置原来属于另一篇文档时，在文档选择器的「原路径历史」中可以预览旧稿或打开为新草稿。升级前已经改名的文档可能仍需按旧路径查找。

**恢复时先保留当前正文。** 点击「恢复此版本」后，7note 会先创建恢复前快照，再将所选版本载入编辑器。自动写回会暂停，确认后按 `⌘S` 才会写入文件。本地版本还可以「打开为新草稿」。

在「设置 → 版本与备份」中调整以下默认行为。

- 每篇文档独立计时，每 5 分钟备份有修改的文档，包含草稿和 SSH 文档。关闭时即使选择「不保存」，默认也会备份尚未记录的修改。备份不会改写原文件。
- 自动版本默认保留 30 天，每篇最多 100 个，快照容量上限默认 2 GB。手动版本长期保留。
- 首次编辑已有文件时默认备份原稿。本地备份失败后会在保存或后续备份时重试。SSH 补备受保留上限限制时，状态栏会提示失败。请先保留窗口，检查上限并确认版本历史里能读到所需内容。
- 本地文档的 Markdown 快照和 SQLite 索引位于 `~/Library/Application Support/7note/Backups/`。
- SSH 文档的版本默认存入服务器的 `~/Desktop/CODEX/7note/backup/`。请使用私有目录，避免将备份提交至 Git。更换目录后，切回旧目录即可查看原有历史。7note 不再将 Mac 上的旧 SSH 快照迁移至服务器，已有资料保留在原处。
- **快照只保留 Markdown 正文和图片链接**，内嵌图片数据会被替换为占位符。请单独保管图片文件，SSH 文档中的内嵌图片请另存后改用链接。

## SSH 远程编辑

在侧栏选择「远程 SSH」。7note 读取 `~/.ssh/config`，支持密钥和 `ProxyJump`，也可以添加主机并选择将密码存入 macOS 钥匙串。连接由 OpenSSH `ControlMaster` 复用。服务器需要 Python 3、POSIX 文件系统和文件锁支持，无需安装常驻服务。

写回已有文件还需要 Python 的 `ctypes` 模块，并要求服务器及文件所在的文件系统支持原子交换（Linux 的 `renameat2` 或 macOS 的 `renamex_np`）。不支持时会停止覆盖。若提示无法确认写入结果，请先另存当前编辑，再核对原路径和提示中的恢复文件。

- **外部修改**默认每 2 秒检查当前标签，每 5 秒检查后台标签。橙色 ↻ 表示服务器文件已改变，红色 ⚠ 表示本地也有修改。默认会在激活标签时询问是否重新载入，点标记可再次打开提示。
- **服务器身份**由实际目标、端口、账号和 OpenSSH 核验的主机密钥共同确定。身份变化或无法确认时，旧标签保留正文并暂停远程操作。请从侧栏单独打开新目标。若首次连接需要确认主机密钥，请先在终端核实目标主机指纹并完成 SSH 确认，再回到 7note 连接。旧版仅按别名保存的密码和收藏目录不会自动应用，可能需要重新输入密码或重新收藏目录。
- **保存与冲突**按 `⌘S` 写回服务器。即使关闭监听，保存前仍会校验内容。启用 SSH 备份时，覆盖前会备份服务器原文，重新载入前会备份未保存的编辑。保护性备份失败时操作会停止。保存保留原文件权限，遇到文件已移走、无法保留权限、符号链接或多重硬链接时停止写入。
- **图片与连接**默认每 3 秒检查当前文档的远程图片，刷新时保留光标和撤销记录。每 10 秒检查连接，意外断开后自动重连，手动断开后需自行连接。可在「设置 → SSH」调整。
- **断线时请保留窗口。** Mac 上的远程会话只记录主机、路径、标签和阅读位置等元数据。未上传的修改只在内存中，强制退出或崩溃可能导致丢失。重启后连接服务器以重新载入原文件，未写回但已备份的内容可从版本历史找回。

<div align="center">
  <img src="docs/assets/remote-ssh.png" width="88%" alt="7note 远程 SSH 工作区" />
</div>

## 写作与导出

- **Markdown 与公式**支持渲染和源码视图、H1–H5 章节折叠、格式刷、文字颜色、高亮和待办事项。可用 `H<sub>2</sub>O` 和 `10<sup>6</sup>` 输入上下标。内置离线 KaTeX，行内公式用 `$...$`，多行公式用 `$$...$$` 公式块。
- **多窗口写作**支持拖动标签排序、将标签拖出为独立窗口。可切换 6 套主题、沉浸模式和中英文界面。
- **分享本地文件**时请同时提供 Markdown 与引用的图片，并保留相对目录结构。可先用「整理图片目录…」将散落的图片复制到一起。
- **Word 和 PDF 导出**保留标题、列表、图片与公式。原生 Swift 导出的 `.docx` 支持可编辑的 OMML 数学公式，可选首行缩进与纯黑正文。A4 PDF 支持分页打印。图片缺失、损坏或无法转换时，导出会停止并列出问题图片，已有文件会保留。遇到同一目标正在导出、目标已被修改、为符号链接或有多个硬链接时，会停止覆盖。导出 Word 前，请先把网络图片保存为本地文件并更新引用。

<div align="center">
  <img src="docs/assets/ai-latex.png" width="88%" alt="公式渲染" />
  <br/><br/>
  <img src="docs/assets/themes.png" width="88%" alt="主题" />
</div>

## 常用快捷键

| 快捷键 | 功能 | 快捷键 | 功能 |
| --- | --- | --- | --- |
| `⌘T` | 新建标签 | `⌘N` | 新建窗口 |
| `⌘S` / `⇧⌘S` | 保存 / 另存为 | `⌘O` | 打开本地文件 |
| `⌥⌘S` | 快速备份 | `⌃⌘H` | 版本历史 |
| `⌘Z` / `⇧⌘Z` | 撤销 / 重做 | `⌘/` | 切换渲染与源码 |
| `⌥⌘E` | 导出 Word | `⇧⌘E` | 导出 PDF |
| `⌘\` | 显示或隐藏侧栏 | `⌥⌘\` | 显示或隐藏格式栏 |
| `⌥⌘C` / `⌥⌘V` | 复制 / 应用格式 | `⇧⌘D` | 切换昼夜主题 |
| `⇧⌘L` | 切换待办事项 | `⇧⌘F` | 沉浸模式 |
| `⌘F` | 查找 | `⌘,` | 设置 |

## 从源码构建

在 macOS 上安装 Xcode Command Line Tools 和 Node.js 22.12 或更高版本。原生界面与文件服务在 `macos/Sources/`，编辑器使用 TypeScript、Vite、Tiptap 和 KaTeX，源码在 `web/src/`。

```bash
git clone https://github.com/Sherry0010/7note.git
cd 7note
npm --prefix web ci

# 构建当前架构的 build/Products.noindex/7note.app
./scripts/build.sh

# 或打包 Apple Silicon 版 ZIP 与 DMG
./scripts/package_dmg.sh
```

构建产物位于 `build/`，脚本不会替换「应用程序」中已安装的 7note。安装依赖后可运行 `./scripts/test.sh`，用临时文件、模拟 SSH 和独立的 WebKit 视图执行回归测试。

## 项目来源与致谢

本项目基于 [Z7777777ZZ/7note](https://github.com/Z7777777ZZ/7note) 继续开发，现由 Sherry0010 独立维护和发布。此版本新增了版本历史和自动备份，并改进了 SSH 远程编辑体验。

感谢原作者 Z7777777ZZ 和原项目的所有贡献者。

本项目遵循 [GNU General Public License v3.0（GPL-3.0）](LICENSE)。
