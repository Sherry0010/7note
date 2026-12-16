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

## v1.1.0 新功能

- **版本历史**支持手动创建版本、定时自动备份、只读预览和恢复。按 `⌥⌘S` 立即备份，按 `⌃⌘H` 查看历史。
- **SSH 编辑**可检测多个标签的外部修改、独立刷新远程图片并在意外断线后重连。远程版本保存在文档所在服务器。
- **编辑器修复**让每个标签在渲染和源码模式下都有独立的撤销与重做记录。连续空段落保存为真实换行，保留空段落数量，兼容旧版自动生成的 `&nbsp;` 占位符。

## 下载与安装

本版本适用于运行 **macOS 13 及以上** 的 **Apple Silicon（M 系列芯片）Mac**。

1. 下载 [7note-v1.1.0-arm64.dmg](https://github.com/Sherry0010/7note/releases/download/v1.1.0/7note-v1.1.0-arm64.dmg)。建议用 `shasum -a 256 7note-v1.1.0-arm64.dmg` 计算 SHA-256，与 [v1.1.0 发布页](https://github.com/Sherry0010/7note/releases/tag/v1.1.0)上的校验值核对。
2. **覆盖升级前，先保存所有修改，尤其是 SSH 文档，并退出旧版。** 打开 DMG，将 `7note.app` 拖入「应用程序」文件夹。
3. 本版本使用临时签名（ad hoc），未经 Apple 公证。首次启动若提示无法验证开发者，确认来源和校验值后，可在「系统设置 → 隐私与安全性」中为 7note 选择「仍要打开」。
4. 安装后，可通过「7note → 检查更新…」获取 [Sherry0010/7note 的最新版本](https://github.com/Sherry0010/7note/releases/latest)。

## 版本历史与恢复

点击顶部时钟图标或按 `⌃⌘H`。选择「创建版本」可填写名称和备注。右侧按日期列出版本，左侧可切换渲染与源码预览。文档选择器也能找到已备份的已关闭草稿。

**恢复时先保留当前正文。** 点击「恢复此版本」后，7note 会先创建恢复前快照，再将所选版本载入编辑器。自动写回会暂停，确认后按 `⌘S` 才会写入文件。本地版本还可以「打开为新草稿」。

在「设置 → 版本与备份」中调整以下默认行为。

- 每篇文档独立计时，每 5 分钟备份有修改的文档，包含草稿和 SSH 文档。关闭时即使选择「不保存」，默认也会备份尚未记录的修改。备份不会改写原文件。
- 自动版本默认保留 30 天，每篇最多 100 个，快照容量上限默认 2 GB。手动版本长期保留。
- 本地文档的 Markdown 快照和 SQLite 索引位于 `~/Library/Application Support/7note/Backups/`。
- SSH 文档的版本默认存入服务器的 `~/Desktop/CODEX/7note/backup/`。请使用私有目录，避免将备份提交至 Git。更换目录后，切回旧目录即可查看原有历史。若 Mac 上有旧版为该主机创建的 SSH 快照，开启 SSH 备份后连接时会将其复制到服务器并逐份校验，保留本机原件。
- **快照只保留 Markdown 正文和图片链接**，内嵌图片数据会被替换为占位符。请单独保管图片文件，SSH 文档中的内嵌图片请另存后改用链接。

## SSH 远程编辑

在侧栏选择「远程 SSH」。7note 读取 `~/.ssh/config`，支持密钥和 `ProxyJump`，也可以添加主机并选择将密码存入 macOS 钥匙串。连接由 OpenSSH `ControlMaster` 复用。服务器需要 Python 3、POSIX 文件系统和文件锁支持，无需安装常驻服务。

- **外部修改**默认每 2 秒检查当前标签，每 5 秒检查后台标签。橙色 ↻ 表示服务器文件已改变，红色 ⚠ 表示本地也有修改。切换到有变化的标签时会询问是否重新载入，点标记可再次打开提示。
- **保存与冲突**按 `⌘S` 写回服务器。即使关闭监听，保存前仍会校验内容。启用 SSH 备份时，覆盖前会备份服务器原文，重新载入前会备份未保存的编辑。保护性备份失败时操作会停止。保存保留原文件权限，遇到文件已移走、无法保留权限、符号链接或多重硬链接时停止写入。
- **图片与连接**默认每 3 秒检查当前文档的远程图片，刷新时保留光标和撤销记录。每 10 秒检查连接，意外断开后自动重连，手动断开后需自行连接。可在「设置 → SSH」调整。
- **断线时请保留窗口。** Mac 上的远程会话只记录主机、路径、标签和阅读位置等元数据。未上传的修改只在内存中，强制退出或崩溃可能导致丢失。重启后连接服务器以重新载入原文件，未写回但已备份的内容可从版本历史找回。

<div align="center">
  <img src="docs/assets/remote-ssh.png" width="88%" alt="7note 远程 SSH 工作区" />
</div>

## 写作与导出

- **Markdown 与公式**支持渲染和源码视图、H1–H5 章节折叠、格式刷、文字颜色、高亮和待办事项。内置离线 KaTeX，可直接粘贴带有 `$...$` 行内公式和 `$$...$$` 块级公式的 Markdown。
- **多窗口写作**支持拖动标签排序、将标签拖出为独立窗口。可切换 6 套主题、沉浸模式和中英文界面。
- **本地文件**可保存为单个 `.md`。含本地或粘贴图片的文档会整理为同名文件夹，使用 `assets/` 中的相对路径，分享时请复制整个目录。
- **Word 和 PDF 导出**保留标题、列表、图片与公式。原生 Swift 导出的 `.docx` 支持可编辑的 OMML 数学公式，可选首行缩进与纯黑正文。A4 PDF 支持分页打印。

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

# 构建当前架构的 build/7note.app
./scripts/build.sh

# 或打包 Apple Silicon 版 ZIP 与 DMG
./scripts/package_dmg.sh
```

构建产物位于 `build/`，脚本不会替换「应用程序」中已安装的 7note。

## 项目来源与致谢

本项目基于 [Z7777777ZZ/7note](https://github.com/Z7777777ZZ/7note) 继续开发，现由 Sherry0010 独立维护和发布。此版本新增了版本历史和自动备份，并改进了 SSH 远程编辑体验。

感谢原作者 Z7777777ZZ 和原项目的所有贡献者。

本项目遵循 [GNU General Public License v3.0（GPL-3.0）](LICENSE)。
