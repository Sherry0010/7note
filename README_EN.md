<div align="center">

<img src="docs/assets/logo.svg" width="84" height="84" alt="7note" />

# 7note

**Writing, effortlessly light.**

A macOS Markdown editor built with Swift and WebKit.<br/>
Edit local notes and SSH files, preview equations, revisit earlier versions and export Word or PDF documents.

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
  <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://github.com/Sherry0010/7note/releases/latest/download/7note-arm64.dmg">Download latest DMG</a> · <a href="https://github.com/Sherry0010/7note/releases">All releases</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="https://github.com/Sherry0010/7note/pulls">Pull requests</a>
</p>

<br/>

<img src="docs/assets/hero.png" width="92%" alt="7note" />

</div>

## About v1.1.5

After SSH reconnects, 7note loads images in small batches and retries failed requests. You can also click Refresh in the SSH sidebar. Equation numbers scroll with long equations, mouse selection is smoother in the rendered editor, and Find has its own undo and redo history. See the [changelog](CHANGELOG.md) and the [latest release](https://github.com/Sherry0010/7note/releases/latest).

## Editing tips

The rendered editor shows links with empty labels as `↗`. Switch to Source mode to inspect or edit the full link. The editor preserves comments, footnotes and YAML when it can isolate the change. If it cannot, it blocks the edit and offers to switch to Source mode.

If a row has more cells than its header, the editor offers to show the complete table in Source mode. Editing other paragraphs preserves those cells. Escape a pipe inside a cell as `\|`, for example `$P(A\|B)$`.

If rendering pasted Markdown would alter comments, footnotes or YAML, 7note switches to Source mode to preserve the original text. Press `⌘Z` to undo the paste. In Source mode, task lists and tables use the current selection.

When you paste rich text with image files, 7note keeps the text and images in order. If the files cannot be matched to the image positions, it leaves your selection untouched and asks you to paste them separately. Switching tabs or views during a resize cancels the drag.

The status bar shows whether the draft has been saved locally for recovery. 7note retries failed saves automatically. Use `⌘S` to save important drafts as files. If 7note cannot read the SSH host list, it leaves the original configuration in place. Check the contents and permissions of `ssh_hosts.json`.

- **One installation.** 7note keeps its app identifier and user data. Builds and rollback copies are less likely to appear as duplicate apps. Existing copies are left in place.
- **In-app updates.** Check for updates even with no open window. If the feed fails, 7note can use the GitHub release asset's SHA-256 digest. Retry failed updates from the same panel. See the [changelog](CHANGELOG.md).

## Download and install

This release requires an **Apple Silicon Mac (arm64)** running **macOS 13 or later**.

1. Download the versioned Apple Silicon DMG from the [latest release](https://github.com/Sherry0010/7note/releases/latest). Run `shasum -a 256` followed by the file path and compare the result with that release’s `SHA256SUMS.txt`.
2. **From 1.1.0, upgrade manually once.** Its updater can hang during quit. Save all changes, especially SSH documents, and quit the old app. Drag `7note.app` from the DMG into Applications, choose Replace and eject the disk image. Open 7note from Applications.
3. This build is ad hoc signed and has no Apple notarization. If macOS cannot verify the developer on first launch, confirm the download source and checksum before choosing **Open Anyway** for 7note in **System Settings → Privacy & Security**.
4. **From 1.1.1 onwards**, choose **7note → Check for Updates → Update & Relaunch** in the installed app. Automatic installation requires a writable location, an HTTPS download and a valid SHA-256 checksum. The app checks the identifier, version, architecture and signature integrity. It keeps the previous app until the new editor is ready. If necessary, use the [release page](https://github.com/Sherry0010/7note/releases/latest) to upgrade manually.

## Version history and recovery

Click the clock icon or press `⌃⌘H`. Choose **New version** to add a name and a note. Select a version by date on the right and switch between Preview and Source on the left. The document selector also lists closed drafts with backups.

After moving or renaming a local file on the same volume, reopen it at its new location to see its history. If another document previously used that location, choose **Previous document** in the document selector to preview its versions or open one as a new draft. For files renamed before upgrading, you may still need to look under the old path.

**Restore keeps a copy of your current text first.** The selected version opens in the editor with automatic writeback paused. Review it and press `⌘S` to save it to the file. For a local version, you can also choose **Open as draft**.

Adjust the defaults in **Settings → Backups**.

- Each changed document has its own five-minute timer, including drafts and SSH files. By default, closing a tab backs up pending changes even if you choose Don’t Save. Backups leave the original file untouched.
- Automatic versions expire after 30 days by default, with up to 100 per document and a default storage limit of 2 GB. Manual versions are retained indefinitely.
- The first edit of an existing file normally backs up the original. If that local snapshot fails, 7note retries on save or during a later backup. If SSH retention limits prevent a retry, keep the window open, check the limits and confirm the version you need is readable in History.
- Local Markdown snapshots and their SQLite index are in `~/Library/Application Support/7note/Backups/`.
- SSH versions default to `~/Desktop/CODEX/7note/backup/` on the host. Use a private folder and keep it out of Git. Switch back to a previous folder to see its history. 7note leaves earlier SSH snapshots on the Mac and no longer migrates them to the server.
- **Snapshots include Markdown text and image references only.** Embedded image data becomes a placeholder. Keep image files separately and replace embedded images in SSH notes with links.

## Saving, closing and external changes

- **Save** updates Markdown in place. Newly pasted or dropped images go into a sibling `name.assets/` folder on save. Existing image links, embedded images and code samples stay as they are. Insert images outside code blocks. You can keep typing while images load. They appear in paste order. A failed import stops any save, export or close operation waiting for it.
- **Safe replacement** requires atomic file exchange. On a removable or network volume without this feature, use Save As with a new filename. If a conflict message gives a recovery path, review both files.
- **Save As** writes only the `.md` file. Relative links may break after a folder change. Use **File → Organize Images…** or right-click a local tab to review source and destination folders, image counts and missing files. Choosing a source folder overrides earlier locations for all relative image links. Copy is the default. Before moving, check the list of original files. If the sources change, review the preview again. Moving originals can break shared links in other documents and older versions. After saving, 7note checks image references in the text and task lists before removing unchanged originals.
- **Close and quit** check for unsaved edits, pending images and unconfirmed restores. Backups never dismiss this prompt. Quitting groups changes across windows into one decision. Failed saves leave the tabs open. If quitting is interrupted after you choose Don’t Save, automatic writes for the discarded edits stay paused until you edit the note again. Discarded drafts stay closed on restart.
- **Auto-reload when there are no unsaved changes** is shared by local and SSH notes and defaults to off. Background tabs wait until selected. Conflicting changes suspend automatic writes for the affected note. Saving always checks for external changes, even with monitoring off. After moving a file in Finder, reopen it at its new location to continue editing. Opening a symlink asks for confirmation before opening its target.

## Remote SSH editing

Choose **Remote SSH** in the sidebar. 7note reads `~/.ssh/config` and supports key authentication and `ProxyJump`. You can also add hosts and save passwords in macOS Keychain. OpenSSH `ControlMaster` reuses connections. The server needs Python 3, a POSIX filesystem and file locking. No background service is required.

Saving an existing file also requires Python’s `ctypes` module and atomic file exchange on both the host and the target filesystem (`renameat2` on Linux or `renamex_np` on macOS). If unavailable, 7note stops the write. If it cannot verify the result, save your edits separately and check both the original path and the recovery file named in the warning.

- **External changes.** By default, 7note checks the active tab every two seconds and background tabs every five seconds. An orange ↻ indicates a server change. A red ⚠ means both sides changed. By default 7note asks before reloading the active tab. Click the marker to reopen the prompt.
- **Server identity** includes the effective destination, port, account and host key verified by OpenSSH. When the identity changes or cannot be confirmed, the old tab keeps its text and suspends remote operations. Open the new destination separately in the sidebar. If the first connection requires host key confirmation, verify the fingerprint and confirm the host in Terminal before reconnecting in 7note. Passwords and pinned folders previously stored by alias alone may need to be entered or pinned again.
- **Saving and conflicts.** Press `⌘S` to write to the server. Content is checked even when monitoring is off. With SSH backups enabled, 7note backs up the server copy before overwriting it and unsaved edits before reloading. A failed protective backup stops the operation. Saves preserve permissions and stop if the file moved, permissions cannot be preserved or the target is a symlink or has multiple hard links.
- **Images and connections.** By default, 7note checks remote images in the active note every three seconds and refreshes them without disturbing the cursor or undo history. It checks the connection every ten seconds and reconnects after unexpected interruptions. Reconnect manually if you disconnected on purpose. Adjust these options in **Settings → SSH**.
- **Keep the window open while offline.** On your Mac, a remote session stores only metadata such as the host, path, tab and reading position. Edits awaiting upload live in memory and can be lost after a crash or force quit. After restarting, reconnect to load the server file. Recover any backed-up edits from version history.

<div align="center">
  <img src="docs/assets/remote-ssh.png" width="88%" alt="7note Remote SSH workspace" />
</div>

## Writing and export

- **Markdown and equations.** Switch between rendered and source views. Fold H1–H5 sections, copy formatting, highlight text and track tasks. Use `H<sub>2</sub>O` and `10<sup>6</sup>` for subscripts and superscripts. Offline KaTeX renders inline `$...$` equations and multiline `$$...$$` blocks.
- **Multiple windows.** Reorder tabs or drag one out to create a new window. Choose from six themes, switch to Focus Mode and change the interface language between English and Chinese.
- **Sharing local files.** Include the referenced images with your Markdown and preserve the relative folder structure. 7note can copy scattered images into one folder with Organize Images.
- **Word and PDF.** Keep headings, lists, images and equations. The native Swift `.docx` exporter supports editable OMML equations, optional first-line indentation and black body text. Export a paginated A4 PDF for printing. If an image is missing, damaged or unsupported, the export stops, lists the affected images and keeps the existing file. The export stops if another export is using the destination, the file has changed, or the target is a symbolic link or has multiple hard links. For Word, save web images locally and update their links first.

<div align="center">
  <img src="docs/assets/ai-latex.png" width="88%" alt="Equation rendering" />
  <br/><br/>
  <img src="docs/assets/themes.png" width="88%" alt="Themes" />
</div>

## Keyboard shortcuts

| Shortcut | Action | Shortcut | Action |
| --- | --- | --- | --- |
| `⌘T` | New tab | `⌘N` | New window |
| `⌘S` / `⇧⌘S` | Save / Save as | `⌘O` | Open local file |
| `⌥⌘S` | Quick backup | `⌃⌘H` | Version history |
| `⌘Z` / `⇧⌘Z` | Undo / Redo | `⌘/` | Toggle source view |
| `⌥⌘E` | Export Word | `⇧⌘E` | Export PDF |
| `⌘\` | Toggle sidebar | `⌥⌘\` | Toggle formatting bar |
| `⌥⌘C` / `⌥⌘V` | Copy / Apply format | `⇧⌘D` | Toggle light/dark theme |
| `⇧⌘L` | Toggle task | `⇧⌘F` | Focus Mode |
| `⌘F` | Find | `⌘,` | Settings |

## Build from source

Install Xcode Command Line Tools and Node.js 22.12 or later on macOS. Native views and file services live in `macos/Sources/`. The editor in `web/src/` uses TypeScript, Vite, Tiptap and KaTeX.

```bash
git clone https://github.com/Sherry0010/7note.git
cd 7note
npm --prefix web ci

# Build build/Products.noindex/7note.app for the current architecture
./scripts/build.sh

# Or package the Apple Silicon ZIP and DMG
./scripts/package_dmg.sh
```

Build products go into `build/`. The scripts leave the installed copy of 7note in Applications untouched. After installing dependencies, run `./scripts/test.sh` to test with temporary files, simulated SSH and isolated WebKit views.

## Project origins and acknowledgments

This project builds on [Z7777777ZZ/7note](https://github.com/Z7777777ZZ/7note). Sherry0010 now maintains and releases it independently. This edition adds version history and automatic backups and improves remote editing over SSH.

Thank you to the original author, Z7777777ZZ, and everyone who contributed to the original project.

This project is distributed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).
