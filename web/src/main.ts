import 'katex/dist/katex.min.css';
import './style.css';
import { version as appVersion } from '../package.json';
import { isNativeApp, nativeBridge, type RemoteStatus } from './bridge';
import { MarkdownEditor } from './editor';
import { applyDomTranslations, translate } from './i18n';
import { SourceHistory } from './sourceHistory';
import type { VersionHistory } from './versionHistory';
import { documentKey, snapshotText, VersionBackups } from './versions';
import { askExternalChange, renderSSHSettings } from './sshSettings';
import { RemoteMonitor } from './remoteMonitor';
import { renderBackupSettings } from './backupSettings';
import { readBlankParagraphs } from './blankParagraphs';
import { resolveTheme, THEMES } from './themes';
import type {
  AppLanguage,
  AppSettingsInfo,
  CopiedFormat,
  EditorFontSize,
  EditorViewMode,
  EditorWidth,
  NativeCommand,
  NoteTab,
  OutlineItem,
  PersistedSession,
  SSHDirEntry,
  SSHHostInfo,
  ThemeId,
  UpdateCheckResult,
} from './types';

const WELCOME_MD = `# 欢迎使用 7note

一款轻量化、专注写作的 macOS Markdown 随手记。打开即写，多标签随开随记，退出后草稿自动保留。

## 常用快捷语法

- 输入 \`# \`、\`## \` 快速创建标题
- 输入 \`- \` 或 \`1. \` 创建列表，输入 \`[ ] \` 创建待办事项
- 输入 \`> \` 创建引用块，输入 \`\`\` 加语言名创建代码块
- 支持 \`**加粗**\`、\`*斜体*\`、\`~~删除线~~\`、\`\` \`行内代码\` \`\` 与 Markdown 表格

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| \`⌘T\` | 新建空白随手记草稿 |
| \`⌘S\` | 保存为本地 \`.md\` 文件 |
| \`⌘/\` | 切换「渲染 / 源码」视图 |
| \`⌘\\\` | 收起或展开左侧大纲栏 |
| \`⌘F\` | 文内查找 |
`;

const TEXT_COLORS = [
  { label: '默认颜色', value: null },
  { label: '柔灰', value: '#8E918F' },
  { label: '晴蓝', value: '#3B82F6' },
  { label: '翠绿', value: '#22A06B' },
  { label: '暖橙', value: '#E67E22' },
  { label: '朱红', value: '#E5484D' },
  { label: '紫罗兰', value: '#9B72CB' },
  { label: '玫粉', value: '#E04F9E' },
];

const BG_COLORS = [
  { label: '无背景色', value: null },
  { label: '柠檬黄', value: 'rgba(251, 188, 4, 0.28)' },
  { label: '天空蓝', value: 'rgba(66, 133, 244, 0.22)' },
  { label: '薄荷绿', value: 'rgba(52, 168, 83, 0.22)' },
  { label: '珊瑚红', value: 'rgba(234, 67, 53, 0.20)' },
  { label: '淡丁香', value: 'rgba(161, 66, 244, 0.20)' },
  { label: '暖杏橙', value: 'rgba(250, 123, 23, 0.22)' },
  { label: '柔云灰', value: 'rgba(154, 160, 166, 0.24)' },
];

const ICON_FILE = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="tab-file-icon"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
const ICON_CLOSE = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

class SevenNoteApp {
  private tabs: NoteTab[] = [];
  private activeTabId = '';
  private sidebarOpen = true;
  private formatBarOpen = true;
  private immersiveMode = false;
  private preImmersiveState: { sidebarOpen: boolean; formatBarOpen: boolean } | null = null;
  private outlineCollapsed = false;
  private filesCollapsed = false;
  private collapsedOutlineKeys = new Set<string>();
  private theme: ThemeId = 'editorial-light';
  private themePopoverOpen = false;
  private exportPopoverOpen = false;
  private settingsOpen = false;
  private fontSize: EditorFontSize = 'standard';
  private editorWidth: EditorWidth = 'standard';
  private autoSaveFiles = false;
  private docxFirstLineIndent = false;
  private docxStripColors = false;
  private language: AppLanguage = 'zh';
  private activeSettingsTab = 'appearance';
  private nativeSettings: AppSettingsInfo | null = null;
  private viewMode: EditorViewMode = 'render';
  private formatPainterMode: 'off' | 'single' | 'locked' = 'off';
  private copiedFormat: CopiedFormat | null = null;
  private findOpen = false;
  private findIndex = 0;
  private activeOutlineId = '';

  // Remote SSH state
  private sidebarSource: 'local' | 'remote' = 'local';
  private sshHosts: SSHHostInfo[] = [];
  private activeSshHostId: string | null = null;
  private activeSshDir = '~';
  private sshEntries: SSHDirEntry[] = [];
  private sshPopoverOpen = false;
  private sshModalMode: 'none' | 'add' | 'password' = 'none';
  private pendingPwHostId: string | null = null;
  private directoryRequest = 0;
  private readonly external = new WeakMap<NoteTab, RemoteStatus>();
  private readonly dismissed = new WeakMap<NoteTab, string>();
  private readonly loadingRemote = new WeakSet<NoteTab>();
  private readonly opening = new Set<string>();
  private prompting = false;
  private readonly monitor = new RemoteMonitor({
    tabs: () => this.tabs,
    active: () => this.getActiveTab(),
    connection: (id, phase, restored) => this.connectionChanged(id, phase, restored),
    revision: (tab, status) => this.detectExternal(tab, status),
    paths: () => this.viewMode === 'render' ? this.mdEditor.remoteImagePaths() : [],
    images: revisions => this.mdEditor.refreshRemoteImages(revisions),
    error: message => this.showToast(message),
  });

  // Auto-update state
  private pendingUpdate: UpdateCheckResult | null = null;
  private updateModalOpen = false;
  private updateDownloading = false;

  private mdEditor: MarkdownEditor;
  private history?: VersionHistory;
  private readonly backups = new VersionBackups((tab, error) => {
    if (error && tab.remote) this.monitor.verify(tab.remote.hostId);
    if (error) this.showToast(`${this.t('backup.failed')} · ${tab.title} · ${error}`);
    if (tab === this.getActiveTab()) this.updateBackupStatus(tab);
  });
  private readonly saving = new WeakSet<NoteTab>();
  private readonly fileTimers = new WeakMap<NoteTab, number>();
  private restoring = false;
  private readonly sourceHistories = new WeakMap<NoteTab, SourceHistory>();
  private saveSessionTimer: number | null = null;
  private uiRefreshTimer: number | null = null;
  private toastTimer: number | null = null;

  // DOM elements
  private elTitlebar = document.getElementById('titlebar')!;
  private elTabsStrip = document.getElementById('tabs-strip')!;
  private elSidebar = document.getElementById('sidebar')!;
  private elCanvas = document.getElementById('canvas')!;
  private elOutlineList = document.getElementById('outline-list')!;
  private elFilesList = document.getElementById('files-list')!;
  private elBtnToggleOutline = document.getElementById('btn-toggle-outline')!;
  private elBtnToggleFiles = document.getElementById('btn-toggle-files')!;
  private elFilesCount = document.getElementById('files-count')!;
  private elEditorScroll = document.getElementById('editor-scroll')!;
  private elEditorMount = document.getElementById('editor-mount')!;
  private elSourceEditor = document.getElementById('source-editor') as HTMLTextAreaElement;
  private elFindBar = document.getElementById('find-bar')!;
  private elFindInput = document.getElementById('find-input') as HTMLInputElement;
  private elFindCount = document.getElementById('find-count')!;
  private elTableBar = document.getElementById('table-bar')!;
  private elStatusDot = document.getElementById('status-dot')!;
  private elStatusPath = document.getElementById('status-path')!;
  private elStatusWords = document.getElementById('status-words')!;
  private elBtnSidebar = document.getElementById('btn-sidebar')!;
  private elBtnSidebarPeek = document.getElementById('btn-sidebar-peek')!;
  private elBtnFocusMode = document.getElementById('btn-focus-mode')!;
  private elBtnExport = document.getElementById('btn-export') as HTMLButtonElement;
  private elExportPopover = document.getElementById('export-popover')!;
  private elBtnFormatPainter = document.getElementById('btn-format-painter') as HTMLButtonElement;
  private elBtnPanelFormatPainter = document.getElementById('btn-panel-format-painter') as HTMLButtonElement;
  private elPanelFormatPainterLabel = document.getElementById('panel-format-painter-label')!;
  private elBtnFormatBar = document.getElementById('btn-format-bar')!;
  private elFormatBar = document.getElementById('format-bar')!;
  private elTextColorGrid = document.getElementById('text-color-grid')!;
  private elBgColorGrid = document.getElementById('bg-color-grid')!;
  private elBtnFind = document.getElementById('btn-find')!;
  private elBtnTheme = document.getElementById('btn-theme')!;
  private elBtnSettings = document.getElementById('btn-settings')!;
  private elThemePopover = document.getElementById('theme-popover')!;
  private elThemeGrid = document.getElementById('theme-grid')!;
  private elSettingsOverlay = document.getElementById('settings-overlay')!;
  private elSettingsThemeGrid = document.getElementById('settings-theme-grid')!;
  private elSettingsPanelTitle = document.getElementById('settings-panel-title')!;
  private elSettingNotesDir = document.getElementById('setting-notes-dir')!;
  private elSettingPdfDir = document.getElementById('setting-pdf-dir')!;
  private elSettingDocxDir = document.getElementById('setting-docx-dir')!;
  private elSettingDefaultDesc = document.getElementById('setting-default-app-desc')!;
  private elSettingDefaultBadge = document.getElementById('setting-default-badge')!;
  private elBtnSetDefaultApp = document.getElementById('btn-set-default-app') as HTMLButtonElement;
  private elToggleFormatBar = document.getElementById('toggle-format-bar') as HTMLInputElement;
  private elToggleAutoSave = document.getElementById('toggle-autosave') as HTMLInputElement;
  private elToggleDocxIndent = document.getElementById('toggle-docx-indent') as HTMLInputElement;
  private elToggleDocxStripColors = document.getElementById('toggle-docx-strip-colors') as HTMLInputElement;
  private elAboutVersion = document.getElementById('about-version')!;
  private elBrandVersion = document.getElementById('brand-version')!;
  private elTabDragGhost = document.getElementById('tab-drag-ghost')!;
  private elTabDragTitle = document.getElementById('tab-drag-title')!;
  private elTabDragHint = document.getElementById('tab-drag-hint')!;
  private elTabContextMenu = document.getElementById('tab-context-menu')!;
  private elCtxDetachTab = document.getElementById('ctx-detach-tab') as HTMLButtonElement;
  private elCtxCloseOthers = document.getElementById('ctx-close-others') as HTMLButtonElement;
  private contextMenuTabId: string | null = null;
  private elToast = document.getElementById('toast')!;
  private elToastText = document.getElementById('toast-text')!;
  private elToastAction = document.getElementById('toast-action') as HTMLButtonElement;
  private elModeRender = document.getElementById('mode-render')!;
  private elModeSource = document.getElementById('mode-source')!;

  // Remote SSH DOM elements
  private elSegSidebarSource = document.getElementById('seg-sidebar-source')!;
  private elLocalFilesPane = document.getElementById('local-files-pane')!;
  private elRemoteFilesPane = document.getElementById('remote-files-pane')!;
  private elBtnSshHostPicker = document.getElementById('btn-ssh-host-picker') as HTMLButtonElement;
  private elSshHostLed = document.getElementById('ssh-host-led')!;
  private elSshHostLabel = document.getElementById('ssh-host-label')!;
  private elBtnSshRefresh = document.getElementById('btn-ssh-refresh') as HTMLButtonElement;
  private elBtnSshAdd = document.getElementById('btn-ssh-add') as HTMLButtonElement;
  private elSshPinsRow = document.getElementById('ssh-pins-row')!;
  private elSshPathBar = document.getElementById('ssh-path-bar')!;
  private elBtnSshUp = document.getElementById('btn-ssh-up') as HTMLButtonElement;
  private elSshCurPath = document.getElementById('ssh-cur-path')!;
  private elBtnSshPinCur = document.getElementById('btn-ssh-pin-cur') as HTMLButtonElement;
  private elBtnSshNewMd = document.getElementById('btn-ssh-new-md') as HTMLButtonElement;
  private elSshTreeList = document.getElementById('ssh-tree-list')!;
  private elSshHostPopover = document.getElementById('ssh-host-popover')!;
  private elSshHostsList = document.getElementById('ssh-hosts-list')!;
  private elBtnSshPopAdd = document.getElementById('btn-ssh-pop-add') as HTMLButtonElement;
  private elSshModalOverlay = document.getElementById('ssh-modal-overlay')!;
  private elSshModalTitle = document.getElementById('ssh-modal-title')!;
  private elSshAddForm = document.getElementById('ssh-add-form') as HTMLFormElement;
  private elSshInAlias = document.getElementById('ssh-in-alias') as HTMLInputElement;
  private elSshInPort = document.getElementById('ssh-in-port') as HTMLInputElement;
  private elSshInHost = document.getElementById('ssh-in-host') as HTMLInputElement;
  private elSshInUser = document.getElementById('ssh-in-user') as HTMLInputElement;
  private elSshInJump = document.getElementById('ssh-in-jump') as HTMLInputElement;
  private elSshInDir = document.getElementById('ssh-in-dir') as HTMLInputElement;
  private elSshInKey = document.getElementById('ssh-in-key') as HTMLInputElement;
  private elSshInPw = document.getElementById('ssh-in-pw') as HTMLInputElement;
  private elSshPwForm = document.getElementById('ssh-pw-form') as HTMLFormElement;
  private elSshPwDesc = document.getElementById('ssh-pw-desc')!;
  private elSshPwInput = document.getElementById('ssh-pw-input') as HTMLInputElement;
  private elSshPwSave = document.getElementById('ssh-pw-save') as HTMLInputElement;
  private elBtnLiveWatch = document.getElementById('btn-live-watch') as HTMLButtonElement;
  private elLiveWatchLabel = document.getElementById('live-watch-label')!;
  private elBtnCheckUpdates = document.getElementById('btn-check-updates') as HTMLButtonElement;
  private elUpdateModalOverlay = document.getElementById('update-modal-overlay')!;
  private elUpdateCurVer = document.getElementById('update-cur-ver')!;
  private elUpdateNewVer = document.getElementById('update-new-ver')!;
  private elUpdateNotes = document.getElementById('update-notes')!;
  private elUpdateProgressWrap = document.getElementById('update-progress-wrap')!;
  private elUpdateProgressBar = document.getElementById('update-progress-bar')!;
  private elUpdateProgressText = document.getElementById('update-progress-text')!;
  private elBtnUpdateInstall = document.getElementById('btn-update-install') as HTMLButtonElement;
  private elBtnUpdateLater = document.getElementById('btn-update-later') as HTMLButtonElement;

  constructor() {
    if (isNativeApp()) {
      document.body.classList.add('is-native');
    }

    this.mdEditor = new MarkdownEditor({
      element: this.elEditorMount,
      onUpdate: () => {
        this.handleContentChanged();
        this.updateFormatBarState();
      },
      onSelectionUpdate: () => {
        this.updateTableBar();
        this.updateFormatBarState();
      },
      onOpenLink: (url) => nativeBridge.openExternalUrl(url),
    });

    this.buildFormatSwatches();
    this.buildThemePicker();
    this.bindEvents();
    this.bindNativeCommands();
    void this.init();
  }

  private async init(): Promise<void> {
    const session = await nativeBridge.loadSession();
    // Older installations opted in to local SSH snapshots. New SSH snapshots
    // always stay on the host, and have a separate default-on preference.
    const backup = session?.backup;
    this.backups.configure(backup?.backupPath ? backup : { ...backup, remote: true }, []);
    this.monitor.configure(session?.ssh ?? {});

    if (session) {
      if (typeof session.sidebarOpen === 'boolean') this.sidebarOpen = session.sidebarOpen;
      this.formatBarOpen = session.formatBarOpen ?? true;
      this.immersiveMode = Boolean(session.immersiveMode);
      this.outlineCollapsed = Boolean(session.outlineCollapsed);
      this.filesCollapsed = Boolean(session.filesCollapsed);
      this.theme = resolveTheme(session.theme).id;
      this.fontSize = session.fontSize ?? 'standard';
      this.editorWidth = session.editorWidth ?? 'standard';
      this.autoSaveFiles = Boolean(session.autoSaveFiles);
      this.docxFirstLineIndent = Boolean(session.docxFirstLineIndent);
      this.docxStripColors = Boolean(session.docxStripColors);
      this.language = session.language === 'en' ? 'en' : 'zh';
    } else {
      const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      this.theme = prefersDark ? 'editorial-dark' : 'editorial-light';
    }

    if (session?.freshWindow) {
      const freshTab = this.createDraftTab();
      this.tabs = [freshTab];
      this.activeTabId = freshTab.id;
    } else if (session?.tabs && session.tabs.length > 0) {
      this.tabs = [];
      for (const savedTab of session.tabs) {
        const awaitingRemote = !!savedTab.remote && (savedTab.awaitingRemote || typeof savedTab.content !== 'string');
        let content = readBlankParagraphs(savedTab.content ?? '');
        let savedContent = savedTab.content === savedTab.savedContent ? content : readBlankParagraphs(savedTab.savedContent ?? '');

        // Refresh clean on-disk files so external edits stay in sync
        if (savedTab.filePath && !savedTab.restorePending && savedTab.content === savedTab.savedContent) {
          const disk = await nativeBridge.readFile(savedTab.filePath);
          if (disk) disk.content = readBlankParagraphs(disk.content);
          if (disk && disk.content !== content) {
            try {
              await this.backups.replacing({ ...savedTab, content, scrollTop: 0 });
              content = disk.content;
              savedContent = disk.content;
            } catch {
              // Preserve the old session but flag it as different from disk.
              savedContent = disk.content;
            }
          }
        }

        const cleanTitle =
          savedTab.isDraft && /^未命名草稿\s+\d+$/.test(savedTab.title) ? '未命名草稿' : savedTab.title;

        this.tabs.push({
          id: savedTab.id,
          title: cleanTitle,
          filePath: savedTab.filePath,
          content,
          savedContent,
          isDraft: savedTab.isDraft,
          restorePending: !awaitingRemote && savedTab.restorePending,
          awaitingRemote,
          scrollTop: savedTab.scrollTop ?? 0,
          remote: savedTab.remote ?? null,
        });
      }

      const validActive = this.tabs.some((t) => t.id === session.activeTabId)
        ? session.activeTabId!
        : this.tabs[0].id;
      this.activeTabId = validActive;
    } else {
      const welcomeTab = this.createDraftTab(WELCOME_MD, '未命名草稿');
      welcomeTab.savedContent = WELCOME_MD;
      this.tabs = [welcomeTab];
      this.activeTabId = welcomeTab.id;
    }

    for (const tab of this.tabs) {
      if (this.isDirty(tab)) this.backups.edited(tab);
    }
    this.applyTheme(this.theme);
    this.applyLanguage();
    this.applyTypographySettings();
    this.applySidebarState();
    this.applySectionStates();
    this.applyFormatBarState();
    this.applyImmersiveState();
    this.loadActiveTabIntoEditor();
    this.renderChrome();
    this.monitor.start();
    if (this.tabs.some(tab => tab.remote)) {
      void this.refreshSshHosts();
      this.scheduleSaveSession();
    }
    void this.refreshNativeSettings();
    this.scheduleSilentUpdateCheck();
    nativeBridge.notifyReady();
  }

  private getActiveTab(): NoteTab {
    return this.tabs.find((t) => t.id === this.activeTabId) || this.tabs[0];
  }

  private isDirty(tab: NoteTab): boolean {
    if (tab.restorePending) return true;
    if (tab.isDraft) {
      return tab.content.trim().length > 0 && tab.content !== tab.savedContent;
    }
    return tab.content !== tab.savedContent;
  }

  private createDraftTab(initialContent = '', customTitle?: string): NoteTab {
    return {
      id: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: customTitle ?? '未命名草稿',
      filePath: null,
      content: initialContent,
      savedContent: '',
      isDraft: true,
      scrollTop: 0,
    };
  }

  private syncActiveTabContentFromEditor(): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    if (this.viewMode === 'render') {
      // onUpdate already recorded user edits. Don't round-trip untouched snapshots
      // through the Markdown serializer on preview, tab changes or session saves.
      this.mdEditor.rememberTab(tab);
    } else {
      // Source input events already updated the model. Preserve raw line endings.
      this.sourceHistories.get(tab)?.rememberSelection(this.elSourceEditor);
    }
    if (!tab.awaitingRemote) tab.scrollTop = this.elEditorScroll.scrollTop;
  }

  private dirOf(filePath: string | null): string | null {
    if (!filePath) return null;
    const idx = filePath.lastIndexOf('/');
    return idx > 0 ? filePath.slice(0, idx) : null;
  }

  private loadActiveTabIntoEditor(): void {
    const tab = this.getActiveTab();
    if (!tab) return;

    const waiting = !!tab.awaitingRemote;
    if (this.mdEditor.editor.isEditable === waiting) this.mdEditor.editor.setEditable(!waiting, false);
    this.elSourceEditor.readOnly = waiting;
    this.elEditorMount.inert = waiting;
    this.elEditorScroll.querySelector('.ssh-resume')?.remove();
    if (waiting && tab.remote) {
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.className = 'pill-btn ssh-resume';
      resume.textContent = this.language === 'en' ? 'Connect to load this document' : '连接服务器并载入此文档';
      resume.onclick = () => {
        const id = tab.remote!.hostId;
        if (this.monitor.phase(id) === 'online') void this.resumeRemote(tab);
        else if (this.monitor.phase(id) !== 'connecting') void this.connectToSshHost(id);
      };
      this.elEditorScroll.prepend(resume);
    }
    this.mdEditor.setRemoteHost(tab.remote?.hostId ?? null);
    this.mdEditor.setBaseDir(this.dirOf(tab.remote ? tab.remote.remotePath : tab.filePath));

    if (this.viewMode === 'render') {
      this.elSourceEditor.classList.add('hidden');
      this.elEditorMount.classList.remove('hidden');
      this.mdEditor.loadTab(tab);
    } else {
      this.elEditorMount.classList.add('hidden');
      this.elSourceEditor.classList.remove('hidden');
      let history = this.sourceHistories.get(tab);
      if (!history || history.text !== tab.content) {
        history = new SourceHistory(tab.content);
        this.sourceHistories.set(tab, history);
      }
      history.restore(this.elSourceEditor);
      this.autoResizeSourceEditor();
    }

    this.elEditorScroll.scrollTop = tab.scrollTop;
    this.monitor.activate(tab);
    if (tab.remote) {
      if (tab.awaitingRemote && this.monitor.phase(tab.remote.hostId) === 'online') void this.resumeRemote(tab);
      void this.promptExternal(tab);
    }
    this.updateOutline();
    this.updateStatusBar();
    this.updateLiveWatchUI();
    this.updateTableBar();
    this.applyFormatBarState();
    this.updateFormatBarState();

    if (this.findOpen && this.elFindInput.value) {
      this.runSearch(0);
    }
  }

  private handleContentChanged(): void {
    const tab = this.getActiveTab();
    if (!tab || tab.awaitingRemote) return;
    const previous = tab.content;
    tab.content = this.viewMode === 'render' ? this.mdEditor.getMarkdown() : this.elSourceEditor.value;
    if (tab.content !== previous) this.backups.edited(tab, previous);

    // Auto-derive friendly title for drafts from first H1 if user wrote one
    if (tab.isDraft && !tab.filePath) {
      const h1 = tab.content.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (h1 && h1.length > 0 && h1.length <= 40) {
        tab.title = h1;
      }
    }

    if (this.uiRefreshTimer) window.clearTimeout(this.uiRefreshTimer);
    this.uiRefreshTimer = window.setTimeout(() => {
      this.renderTabs();
      this.renderSidebarFiles();
      this.updateOutline();
      this.updateStatusBar();
    }, 120);

    this.scheduleSaveSession();

    if (this.autoSaveFiles && tab.filePath && !tab.isDraft && !tab.restorePending) {
      this.scheduleAutoSaveFile(tab);
    }
  }

  private scheduleAutoSaveFile(tab: NoteTab): void {
    window.clearTimeout(this.fileTimers.get(tab));
    this.fileTimers.set(tab, window.setTimeout(() => {
      if (!this.tabs.includes(tab) || !this.autoSaveFiles || !tab.filePath || tab.restorePending || !this.isDirty(tab)) return;
      if (this.saving.has(tab) || (this.history?.isOpen && tab === this.getActiveTab())) {
        this.scheduleAutoSaveFile(tab);
        return;
      }
      void this.saveTab(tab, false, false);
    }, 1500));
  }

  private scheduleSaveSession(): void {
    if (this.saveSessionTimer) window.clearTimeout(this.saveSessionTimer);
    this.saveSessionTimer = window.setTimeout(() => {
      void this.persistSessionNow();
    }, 500);
  }

  private async persistSessionNow(): Promise<boolean> {
    this.syncActiveTabContentFromEditor();
    const session: PersistedSession = {
      backup: this.backups.settings,
      ssh: this.monitor.settings,
      activeTabId: this.activeTabId,
      sidebarOpen: this.sidebarOpen,
      formatBarOpen: this.formatBarOpen,
      immersiveMode: this.immersiveMode,
      outlineCollapsed: this.outlineCollapsed,
      filesCollapsed: this.filesCollapsed,
      theme: this.theme,
      fontSize: this.fontSize,
      editorWidth: this.editorWidth,
      autoSaveFiles: this.autoSaveFiles,
      docxFirstLineIndent: this.docxFirstLineIndent,
      docxStripColors: this.docxStripColors,
      language: this.language,
      tabs: this.tabs.map((t) => ({
        id: t.id,
        title: t.title,
        filePath: t.filePath,
        content: t.remote ? '' : t.content,
        savedContent: t.remote ? '' : t.savedContent,
        awaitingRemote: !!t.remote,
        scrollTop: t.scrollTop,
        isDraft: t.isDraft,
        restorePending: t.restorePending,
        remote: t.remote ?? null,
      })),
    };
    return nativeBridge.saveSession(session);
  }

  // ==================== Tab Operations ====================

  newTab(): void {
    this.syncActiveTabContentFromEditor();
    const tab = this.createDraftTab();
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    this.loadActiveTabIntoEditor();
    this.renderChrome();
    this.focusEditor();
    this.scheduleSaveSession();
  }

  selectTab(id: string): void {
    if (id === this.activeTabId) return;
    this.syncActiveTabContentFromEditor();
    this.activeTabId = id;
    this.activeOutlineId = '';
    this.collapsedOutlineKeys.clear();
    this.loadActiveTabIntoEditor();
    this.renderChrome();
    if (this.sidebarSource === 'remote') this.renderSshTree();
    this.scheduleSaveSession();
  }

  async closeTab(id?: string): Promise<void> {
    const targetId = id ?? this.activeTabId;
    const idx = this.tabs.findIndex((t) => t.id === targetId);
    if (idx === -1) return;

    if (targetId === this.activeTabId) {
      this.syncActiveTabContentFromEditor();
    }
    const tab = this.tabs[idx];

    if (this.isDirty(tab)) {
      window.clearTimeout(this.fileTimers.get(tab));
      const content = tab.content;
      const choice = await nativeBridge.confirmCloseUnsaved(tab.title, this.backups.onClose(tab));
      if (this.tabs[idx] !== tab || tab.content !== content) return;
      if (choice === 'cancel') {
        if (this.autoSaveFiles && tab.filePath && !tab.restorePending) this.scheduleAutoSaveFile(tab);
        return;
      }
      if (choice === 'save') {
        const ok = await this.saveTab(tab, false);
        if (!ok || this.tabs[idx] !== tab || this.isDirty(tab)) return;
      }
    }

    if (this.backups.status(tab).changed || this.backups.status(tab).error) {
      const previous = tab.content;
      try {
        await this.backups.flush([tab]);
      } catch {
        return; // Keep an unsaved tab accessible when the backup failed.
      }
      if (tab.content !== previous || this.tabs[idx] !== tab) return;
    }
    this.backups.stop(tab);
    window.clearTimeout(this.fileTimers.get(tab));
    const closingActive = targetId === this.activeTabId;
    this.tabs.splice(idx, 1);
    if (this.tabs.length === 0) {
      const windowCount = await nativeBridge.getWindowCount();
      if (windowCount > 1) {
        nativeBridge.closeWindow();
        return;
      }
      const fresh = this.createDraftTab();
      this.tabs.push(fresh);
      this.activeTabId = fresh.id;
    } else if (closingActive) {
      this.activeTabId = this.tabs[Math.max(0, idx - 1)].id;
    }

    if (closingActive) this.loadActiveTabIntoEditor();
    this.renderChrome();
    if (this.sidebarSource === 'remote') this.renderSshTree();
    this.scheduleSaveSession();
  }

  detachTabToNewWindow(id: string): void {
    if (this.tabs.length <= 1) return;
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;

    this.syncActiveTabContentFromEditor();
    const [tab] = this.tabs.splice(idx, 1);
    this.backups.stop(tab);
    window.clearTimeout(this.fileTimers.get(tab));

    if (tab.id === this.activeTabId) {
      this.activeTabId = this.tabs[Math.max(0, idx - 1)].id;
    }

    this.loadActiveTabIntoEditor();
    this.renderChrome();
    void this.persistSessionNow();

    nativeBridge.detachTab({
      restorePending: tab.restorePending,
      awaitingRemote: tab.awaitingRemote,
      id: tab.id,
      title: tab.title,
      filePath: tab.filePath,
      content: tab.content,
      savedContent: tab.savedContent,
      isDraft: tab.isDraft,
      remote: tab.remote ?? null,
    });
  }

  private async closeOtherTabs(keepId: string): Promise<void> {
    const others = this.tabs.filter((t) => t.id !== keepId).map((t) => t.id);
    for (const id of others) {
      await this.closeTab(id);
    }
  }

  async saveActiveTab(forceSaveAs = false): Promise<boolean> {
    this.syncActiveTabContentFromEditor();
    const tab = this.getActiveTab();
    return this.saveTab(tab, forceSaveAs);
  }

  private async saveTab(tab: NoteTab, forceSaveAs: boolean, explicit = true): Promise<boolean> {
    if (tab.awaitingRemote || this.prompting || this.saving.has(tab) || this.restoring || (!explicit && tab.restorePending)) return false;
    this.saving.add(tab);
    const oldKey = documentKey(tab);
    try {
      const ok = await this.writeTab(tab, forceSaveAs);
      if (!ok) return false;
      if (explicit) tab.restorePending = false;
      this.scheduleSaveSession();
      this.renderChrome();
      try {
        await this.backups.saved(tab, oldKey, forceSaveAs, explicit);
      } catch (error) {
        this.showToast(`${this.t('backup.failed')} · ${error}`);
      }
      return true;
    } finally {
      this.saving.delete(tab);
    }
  }

  private async writeTab(tab: NoteTab, forceSaveAs: boolean): Promise<boolean> {
    if (tab.remote && !forceSaveAs) {
      return this.saveRemoteTab(tab);
    }

    const suggestedName = tab.title.endsWith('.md') ? tab.title : `${tab.title}.md`;
    const submitted = tab.content;
    const result = await nativeBridge.saveFile({
      filePath: tab.filePath,
      suggestedName,
      content: submitted,
      forceSaveAs,
    });

    if (!result.saved) return false;

    const contentRewritten = tab.content === submitted && typeof result.content === 'string' && result.content !== submitted;
    if (result.filePath) {
      if (tab.remote) {
        tab.remote = null;
      }
      tab.filePath = result.filePath;
      tab.title = result.title || result.filePath.split('/').pop() || tab.title;
      tab.isDraft = false;
    }
    tab.savedContent = result.content ?? submitted;
    if (contentRewritten) tab.content = tab.savedContent;

    if (tab.id === this.activeTabId) {
      this.mdEditor.setRemoteHost(null);
      this.mdEditor.setBaseDir(this.dirOf(tab.filePath));
      if (contentRewritten) {
        const scrollTop = this.elEditorScroll.scrollTop;
        this.loadActiveTabIntoEditor();
        this.elEditorScroll.scrollTop = scrollTop;
      }
    }

    this.renderChrome();
    this.updateStatusBar();
    this.scheduleSaveSession();
    return true;
  }

  async exportActiveTabPdf(): Promise<void> {
    this.syncActiveTabContentFromEditor();
    const tab = this.getActiveTab();
    if (!tab) return;

    // Ensure rendered DOM reflects latest content even when exporting from source mode
    this.mdEditor.setRemoteHost(tab.remote?.hostId ?? null);
    this.mdEditor.setBaseDir(this.dirOf(tab.remote ? tab.remote.remotePath : tab.filePath));
    if (this.viewMode === 'source') {
      this.mdEditor.loadTab(tab);
    }

    const html = this.mdEditor.getExportHTML();
    const baseName = tab.title.replace(/\.(md|markdown|mdown|mkd|txt)$/i, '') || '未命名';
    const currentTheme = resolveTheme(this.theme);
    const result = await nativeBridge.exportPdf({
      html,
      suggestedName: `${baseName}.pdf`,
      filePath: tab.filePath,
      accentColor: currentTheme.pdfAccentHex,
    });

    if (result.exported && result.filePath) {
      this.showToast(
        this.t('toast.exportedPdf', { name: result.title || `${baseName}.pdf` }),
        this.t('toast.reveal'),
        () => nativeBridge.revealInFinder(result.filePath!),
      );
    } else if (result.error) {
      this.showToast(this.t('toast.exportFailed', { err: result.error }));
    }
  }

  async exportActiveTabDocx(): Promise<void> {
    this.toggleExportPopover(false);
    this.syncActiveTabContentFromEditor();
    const tab = this.getActiveTab();
    if (!tab) return;

    this.mdEditor.setRemoteHost(tab.remote?.hostId ?? null);
    this.mdEditor.setBaseDir(this.dirOf(tab.remote ? tab.remote.remotePath : tab.filePath));
    if (this.viewMode === 'source') {
      this.mdEditor.loadTab(tab);
    }

    const docJSON = this.mdEditor.getDocJSON();
    const baseName = tab.title.replace(/\.(md|markdown|mdown|mkd|txt)$/i, '') || '未命名';
    const result = await nativeBridge.exportDocx({
      docJSON,
      suggestedName: `${baseName}.docx`,
      filePath: tab.remote ? tab.remote.remotePath : tab.filePath,
      remoteHostId: tab.remote?.hostId ?? null,
      options: {
        firstLineIndent: this.docxFirstLineIndent,
        stripColors: this.docxStripColors,
      },
    });

    if (result.exported && result.filePath) {
      this.showToast(
        this.t('toast.exportedDocx', { name: result.title || `${baseName}.docx` }),
        this.t('toast.reveal'),
        () => nativeBridge.revealInFinder(result.filePath!),
      );
    } else if (result.error) {
      this.showToast(this.t('toast.exportFailed', { err: result.error }));
    }
  }

  toggleExportPopover(forceState?: boolean): void {
    const next = forceState ?? !this.exportPopoverOpen;
    if (next) this.toggleThemePopover(false);
    this.exportPopoverOpen = next;
    this.elExportPopover.classList.toggle('hidden', !next);
    this.elBtnExport.classList.toggle('active', next);
    this.elBtnExport.setAttribute('aria-expanded', next ? 'true' : 'false');
  }

  private showToast(message: string, actionLabel?: string, onAction?: () => void): void {
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.elToastText.textContent = message;
    if (actionLabel && onAction) {
      this.elToastAction.textContent = actionLabel;
      this.elToastAction.classList.remove('hidden');
      this.elToastAction.onclick = () => {
        onAction();
        this.elToast.classList.add('hidden');
      };
    } else {
      this.elToastAction.classList.add('hidden');
      this.elToastAction.onclick = null;
    }
    this.elToast.classList.remove('hidden');
    this.toastTimer = window.setTimeout(() => {
      this.elToast.classList.add('hidden');
    }, 4500);
  }

  async openFileDialog(): Promise<void> {
    const files = await nativeBridge.openFileDialog();
    if (files.length > 0) {
      this.openExternalFiles(files);
    }
  }

  private openFileTab(file: Pick<NoteTab, 'title' | 'content' | 'filePath' | 'remote'>): void {
    // Replace the empty draft itself, so even an empty file starts with fresh history.
    const current = this.getActiveTab();
    if (this.tabs.length === 1 && current.isDraft && !current.restorePending && !current.content.trim()) {
      this.backups.stop(current);
      this.tabs.pop();
    }
    const tab = { ...this.createDraftTab(), ...file, savedContent: file.content, isDraft: false };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
  }

  async openExternalFiles(files: Array<{ filePath: string; title: string; content: string }>): Promise<void> {
    files = files.map(file => ({ ...file, content: readBlankParagraphs(file.content) }));
    // Do all asynchronous protection before changing activeTabId. A session
    // flush during I/O must never pair one tab's editor with another tab.
    const protectedContent = new Map<NoteTab, string>();
    if (isNativeApp()) {
      for (const f of files) {
        const tab = this.tabs.find(t => t.filePath === f.filePath);
        if (!tab || this.isDirty(tab) || tab.content === f.content) continue;
        const previous = tab.content;
        try {
          await this.backups.replacing(tab);
          protectedContent.set(tab, previous);
        } catch {
          // Keep this tab intact, but still allow the other files to open.
        }
      }
    }
    if (this.history?.isOpen) return;
    this.syncActiveTabContentFromEditor();
    for (const f of files) {
      const existing = this.tabs.find((t) => t.filePath === f.filePath);
      if (existing) {
        if (!this.isDirty(existing) && existing.content !== f.content &&
            (!isNativeApp() || protectedContent.get(existing) === existing.content)) {
          existing.content = f.content;
          existing.savedContent = f.content;
          this.backups.status(existing).firstEdit = true;
        }
        this.activeTabId = existing.id;
      } else {
        this.openFileTab(f);
      }
    }
    this.loadActiveTabIntoEditor();
    this.renderChrome();
    if (this.sidebarSource === 'remote') this.renderSshTree();
    this.scheduleSaveSession();
  }

  // ==================== View Modes, Theme, Sidebar ====================

  setViewMode(mode: EditorViewMode): void {
    if (mode === this.viewMode) return;
    if (mode === 'source' && this.formatPainterMode !== 'off') {
      this.deactivateFormatPainter(false);
    }
    this.syncActiveTabContentFromEditor();
    this.viewMode = mode;
    this.elModeRender.classList.toggle('active', mode === 'render');
    this.elModeSource.classList.toggle('active', mode === 'source');
    this.loadActiveTabIntoEditor();
    this.focusEditor();
  }

  toggleViewMode(): void {
    this.setViewMode(this.viewMode === 'render' ? 'source' : 'render');
  }

  toggleSidebar(): void {
    this.sidebarOpen = !this.sidebarOpen;
    if (this.sidebarOpen && this.immersiveMode) {
      this.immersiveMode = false;
      this.preImmersiveState = null;
      this.applyImmersiveState();
    }
    this.applySidebarState();
    this.scheduleSaveSession();
  }

  private applySidebarState(): void {
    this.elSidebar.classList.toggle('collapsed', !this.sidebarOpen);
    this.elCanvas.classList.toggle('full-width', !this.sidebarOpen);
    this.elBtnSidebar.classList.toggle('active', this.sidebarOpen);
    this.elBtnSidebarPeek.classList.toggle('hidden', this.sidebarOpen);
  }

  toggleImmersiveMode(forceState?: boolean): void {
    const next = forceState ?? !this.immersiveMode;
    if (next === this.immersiveMode) return;
    this.immersiveMode = next;

    if (this.immersiveMode) {
      this.preImmersiveState = {
        sidebarOpen: this.sidebarOpen,
        formatBarOpen: this.formatBarOpen,
      };
      this.sidebarOpen = false;
      this.formatBarOpen = false;
    } else if (this.preImmersiveState) {
      this.sidebarOpen = this.preImmersiveState.sidebarOpen;
      this.formatBarOpen = this.preImmersiveState.formatBarOpen;
      this.preImmersiveState = null;
    } else {
      this.sidebarOpen = true;
    }

    this.applyImmersiveState();
    this.applySidebarState();
    this.applyFormatBarState();
    this.scheduleSaveSession();
  }

  private applyImmersiveState(): void {
    document.body.classList.toggle('is-immersive', this.immersiveMode);
    this.elBtnFocusMode.classList.toggle('active', this.immersiveMode);
    this.elBtnFocusMode.title = this.immersiveMode ? '退出沉浸模式 (⇧⌘F)' : '沉浸模式 (⇧⌘F)';
  }

  private applySectionStates(): void {
    this.elBtnToggleOutline.classList.toggle('is-collapsed', this.outlineCollapsed);
    this.elBtnToggleOutline.setAttribute('aria-expanded', String(!this.outlineCollapsed));
    this.elOutlineList.classList.toggle('collapsed', this.outlineCollapsed);

    this.elBtnToggleFiles.classList.toggle('is-collapsed', this.filesCollapsed);
    this.elBtnToggleFiles.setAttribute('aria-expanded', String(!this.filesCollapsed));
    this.elFilesList.classList.toggle('collapsed', this.filesCollapsed);
  }

  toggleFormatBar(forceState?: boolean): void {
    this.formatBarOpen = forceState ?? !this.formatBarOpen;
    if (this.formatBarOpen && this.immersiveMode) {
      this.immersiveMode = false;
      this.preImmersiveState = null;
      this.applyImmersiveState();
    }
    this.applyFormatBarState();
    this.updateFormatBarState();
    this.scheduleSaveSession();
  }

  private applyFormatBarState(): void {
    const visible = this.formatBarOpen && this.viewMode === 'render';
    this.elFormatBar.classList.toggle('hidden', !visible);
    this.elCanvas.classList.toggle('has-format-bar', visible);
    this.elBtnFormatBar.classList.toggle('active', this.formatBarOpen);
    this.elToggleFormatBar.checked = this.formatBarOpen;
  }

  private buildFormatSwatches(): void {
    this.elTextColorGrid.innerHTML = '';
    for (const item of TEXT_COLORS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch-btn${item.value ? '' : ' swatch-reset'}`;
      btn.title = item.label;
      btn.dataset.textColor = item.value ?? '';
      if (item.value) {
        btn.innerHTML = `<span style="color:${item.value}">A</span>`;
      } else {
        btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><line x1="6.5" y1="17.5" x2="17.5" y2="6.5"/></svg>`;
      }
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        this.mdEditor.setTextColor(item.value);
        this.updateFormatBarState();
      });
      this.elTextColorGrid.appendChild(btn);
    }

    this.elBgColorGrid.innerHTML = '';
    for (const item of BG_COLORS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch-btn${item.value ? '' : ' swatch-reset'}`;
      btn.title = item.label;
      btn.dataset.bgColor = item.value ?? '';
      if (item.value) {
        btn.innerHTML = `<span class="swatch-dot" style="background:${item.value}"></span>`;
      } else {
        btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><line x1="6.5" y1="17.5" x2="17.5" y2="6.5"/></svg>`;
      }
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        this.mdEditor.setHighlight(item.value);
        this.updateFormatBarState();
      });
      this.elBgColorGrid.appendChild(btn);
    }
  }

  private normalizeColor(c: string | null): string {
    return (c || '').replace(/\s+/g, '').toLowerCase();
  }

  private updateFormatBarState(): void {
    if (!this.formatBarOpen || this.viewMode !== 'render') return;
    const fmt = this.mdEditor.getFormattingState();
    this.elFormatBar.querySelectorAll<HTMLButtonElement>('[data-fmt]').forEach((btn) => {
      const key = btn.dataset.fmt as keyof Pick<typeof fmt, 'bold' | 'italic' | 'underline' | 'strike'>;
      btn.classList.toggle('active', Boolean(fmt[key]));
    });

    const curText = this.normalizeColor(fmt.textColor);
    this.elTextColorGrid.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((btn) => {
      const val = this.normalizeColor(btn.dataset.textColor || null);
      btn.classList.toggle('active', val === curText);
    });

    const curBg = this.normalizeColor(fmt.highlight);
    this.elBgColorGrid.querySelectorAll<HTMLButtonElement>('.swatch-btn').forEach((btn) => {
      const val = this.normalizeColor(btn.dataset.bgColor || null);
      btn.classList.toggle('active', val === curBg);
    });
  }

  private t(key: string, vars?: Record<string, string | number>): string {
    return translate(this.language, key, vars);
  }

  private applyLanguage(): void {
    applyDomTranslations(this.language);
    this.showBackupSettings();
    this.showSSHSettings();
    document.querySelectorAll<HTMLButtonElement>('#seg-language button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.language === this.language);
    });
    this.syncFormatPainterUI();
    this.updateOutline();
    this.updateStatusBar();
    this.updateLiveWatchUI();
    this.renderSshHostBar();
    this.selectSettingsTab(this.activeSettingsTab);
    if (this.nativeSettings) {
      this.renderNativeSettings(this.nativeSettings);
    }
  }

  private describeCopiedFormat(fmt: CopiedFormat): string {
    const parts: string[] = [];
    if (fmt.blockType === 'heading' && fmt.headingLevel) {
      parts.push(`H${fmt.headingLevel}`);
    }
    if (fmt.bold) parts.push(this.t('fmtDesc.bold'));
    if (fmt.italic) parts.push(this.t('fmtDesc.italic'));
    if (fmt.underline) parts.push(this.t('fmtDesc.underline'));
    if (fmt.strike) parts.push(this.t('fmtDesc.strike'));
    if (fmt.code) parts.push(this.t('fmtDesc.code'));
    if (fmt.textColor) parts.push(this.t('fmtDesc.color'));
    if (fmt.highlight) parts.push(this.t('fmtDesc.highlight'));
    return parts.length > 0 ? parts.join(' · ') : this.t('fmtDesc.plain');
  }

  private syncFormatPainterUI(): void {
    const active = this.formatPainterMode !== 'off';
    const locked = this.formatPainterMode === 'locked';
    this.elBtnFormatPainter.classList.toggle('active', active);
    this.elBtnFormatPainter.classList.toggle('locked', locked);
    this.elBtnPanelFormatPainter.classList.toggle('active', active);
    this.elBtnPanelFormatPainter.classList.toggle('locked', locked);
    this.elPanelFormatPainterLabel.textContent = locked
      ? this.t('fmt.painterLocked')
      : active
        ? this.t('fmt.painterActive')
        : this.t('fmt.painter');
    this.elEditorScroll.classList.toggle('format-painter-active', active);
  }

  private activateFormatPainter(mode: 'single' | 'locked'): void {
    if (this.viewMode !== 'render') {
      this.showToast(this.t('toast.painterRenderOnly'));
      return;
    }
    if (mode === 'single' || !this.copiedFormat) {
      this.copiedFormat = this.mdEditor.captureFormat();
    }
    this.formatPainterMode = mode;
    this.syncFormatPainterUI();
    const desc = this.describeCopiedFormat(this.copiedFormat);
    if (mode === 'locked') {
      this.showToast(this.t('toast.painterLocked', { desc }));
    } else {
      this.showToast(this.t('toast.painterArmed', { desc }));
    }
  }

  private deactivateFormatPainter(notify = false): void {
    if (this.formatPainterMode === 'off') return;
    this.formatPainterMode = 'off';
    this.syncFormatPainterUI();
    if (notify) {
      this.showToast(this.t('toast.painterExit'));
    }
  }

  private handleFormatPainterButtonClick(e: MouseEvent): void {
    if (e.detail >= 2) {
      this.activateFormatPainter('locked');
      return;
    }
    if (this.formatPainterMode !== 'off') {
      this.deactivateFormatPainter(true);
    } else {
      this.activateFormatPainter('single');
    }
  }

  private applyCopiedFormatFromShortcut(): void {
    if (this.viewMode !== 'render') {
      this.showToast(this.t('toast.painterRenderOnly'));
      return;
    }
    if (!this.copiedFormat) {
      this.showToast(this.t('toast.painterEmpty'));
      return;
    }
    if (this.mdEditor.applyFormat(this.copiedFormat)) {
      this.updateFormatBarState();
      if (this.formatPainterMode === 'single') {
        this.deactivateFormatPainter(false);
      }
      this.showToast(this.t('toast.painterApplied', { desc: this.describeCopiedFormat(this.copiedFormat) }));
    }
  }

  toggleTheme(): void {
    const next = resolveTheme(this.theme).pairId;
    this.setTheme(next);
  }

  setTheme(themeId: string, broadcast = true): void {
    const def = resolveTheme(themeId);
    this.applyTheme(def.id);
    this.scheduleSaveSession();
    if (broadcast) {
      nativeBridge.broadcastPrefs({ theme: def.id });
    }
  }

  toggleThemePopover(forceState?: boolean): void {
    const next = forceState ?? !this.themePopoverOpen;
    if (next) this.toggleExportPopover(false);
    this.themePopoverOpen = next;
    this.elThemePopover.classList.toggle('hidden', !this.themePopoverOpen);
    this.elBtnTheme.classList.toggle('active', this.themePopoverOpen);
  }

  private buildThemePicker(): void {
    const renderCards = (container: HTMLElement, closePopoverOnPick: boolean) => {
      container.innerHTML = '';
      for (const t of THEMES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theme-card';
        btn.dataset.themeOption = t.id;
        btn.innerHTML = `
          <div class="theme-card-preview">
            <span class="theme-preview-side" style="background:${t.chromeHex}"></span>
            <span class="theme-preview-canvas" style="background:${t.canvasHex}">
              <span class="theme-preview-accent" style="background:${t.accentHex}"></span>
            </span>
          </div>
          <div class="theme-card-meta">
            <span class="theme-card-name">${t.name}</span>
            <span class="theme-card-sub">${t.subtitle}</span>
          </div>`;
        btn.addEventListener('click', () => {
          this.setTheme(t.id);
          if (closePopoverOnPick) this.toggleThemePopover(false);
        });
        container.appendChild(btn);
      }
    };
    renderCards(this.elThemeGrid, true);
    renderCards(this.elSettingsThemeGrid, false);
  }

  private applyTheme(themeId: ThemeId): void {
    const def = resolveTheme(themeId);
    this.theme = def.id;
    document.body.setAttribute('data-theme', def.id);
    document.body.setAttribute('data-appearance', def.appearance);
    document.querySelectorAll<HTMLButtonElement>('.theme-card').forEach((card) => {
      card.classList.toggle('active', card.dataset.themeOption === def.id);
    });
    nativeBridge.setNativeTheme({
      theme: def.id,
      appearance: def.appearance,
      chromeHex: def.chromeHex,
    });
  }

  private applyTypographySettings(): void {
    document.body.setAttribute('data-font-size', this.fontSize);
    document.body.setAttribute('data-editor-width', this.editorWidth);
    document.querySelectorAll<HTMLButtonElement>('#seg-language button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.language === this.language);
    });
    document.querySelectorAll<HTMLButtonElement>('#seg-font-size button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fontSize === this.fontSize);
    });
    document.querySelectorAll<HTMLButtonElement>('#seg-editor-width button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.editorWidth === this.editorWidth);
    });
    this.elToggleAutoSave.checked = this.autoSaveFiles;
    this.elToggleDocxIndent.checked = this.docxFirstLineIndent;
    this.elToggleDocxStripColors.checked = this.docxStripColors;
  }

  // ==================== Local version snapshots ====================

  private showSSHSettings(): void {
    renderSSHSettings(this.language, this.monitor.settings, settings => {
      this.monitor.configure(settings);
      this.showSSHSettings();
      this.updateLiveWatchUI();
      this.scheduleSaveSession();
      nativeBridge.broadcastPrefs({ ssh: settings });
    });
  }

  private showBackupSettings(): void {
    renderBackupSettings(this.language, this.backups.settings, settings => {
      const previous = this.backups.settings;
      this.backups.configure(settings, this.tabs);
      if (settings.remote && (!previous.remote || previous.backupPath !== settings.backupPath)) {
        for (const host of this.sshHosts) if (host.connected) void this.migrateVersions(host.id);
      }
      this.showBackupSettings();
      this.scheduleSaveSession();
      nativeBridge.broadcastPrefs({ backup: settings });
    });
  }

  private updateBackupStatus(tab: NoteTab): void {
    const badge = document.getElementById('backup-status')!;
    const { last, error } = this.backups.status(tab);
    badge.classList.toggle('hidden', !tab.restorePending && !last && !error);
    badge.classList.toggle('pending', !!tab.restorePending);
    badge.classList.toggle('failed', !!error);
    badge.title = error || (last ? new Date(last.createdAt).toLocaleString() : this.t('tip.history'));
    badge.textContent = tab.restorePending ? this.t('backup.pending') : error ? this.t('backup.failed') :
      last ? this.t('backup.last', {
        time: new Date(last.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
      }) : '';
  }

  private async openHistory(quick = false): Promise<void> {
    const tab = this.getActiveTab();
    if (!tab || tab.awaitingRemote || this.history?.isOpen) return;
    if (!isNativeApp()) {
      this.showToast(this.t('backup.desktop'));
      return;
    }
    this.toggleThemePopover(false);
    this.toggleExportPopover(false);
    if (this.settingsOpen) this.closeSettings();
    this.syncActiveTabContentFromEditor();
    const key = documentKey(tab);
    const current = tab.content;
    const assertCurrent = () => {
      if (tab !== this.getActiveTab() || key !== documentKey(tab) || tab.content !== current || this.saving.has(tab)) {
        throw new Error(this.t('backup.changed'));
      }
    };
    if (quick) {
      if (!this.backups.allowed(tab)) {
        this.showToast(this.t('backup.remoteDisabled'));
        return;
      }
      void this.backups.create(tab, 'manual').then(() => this.showToast(this.t(tab.remote ? 'backup.remoteCreated' : 'backup.created'))).catch(() => {});
      return;
    }
    if (!this.history) {
      try {
        const { VersionHistory } = await import('./versionHistory');
        this.history ??= new VersionHistory();
        assertCurrent();
      } catch (error) {
        this.showToast(String(error));
        return;
      }
    }
    this.history.open({
      key, title: tab.title, language: this.language, current: snapshotText(current),
      canCreate: this.backups.allowed(tab), disabledReason: this.t('backup.remoteDisabled'),
      list: async requested => {
        const versions = await this.backups.list(requested);
        if (requested === key && tab === this.getActiveTab()) {
          this.backups.status(tab).last = versions[0];
          this.updateBackupStatus(tab);
        }
        return versions;
      },
      documents: () => this.backups.documents(key),
      read: (requested, id) => this.backups.read(requested, id),
      create: async (name, note) => {
        assertCurrent();
        await this.backups.create(tab, 'manual', current, name, note);
      },
      restore: async (version, content) => {
        assertCurrent();
        if (snapshotText(current) !== current) throw new Error(this.t(tab.remote ? 'backup.remoteInline' : 'backup.inline'));
        this.restoring = true;
        try {
          // Never replace the working copy if either write fails.
          await this.backups.create(tab, 'beforeRestore', current);
          assertCurrent();
          await this.backups.create(tab, 'restore', content, '', version.name || new Date(version.createdAt).toLocaleString());
          assertCurrent();
          window.clearTimeout(this.fileTimers.get(tab));
          tab.content = content;
          // Both server records have been acknowledged. Closing before ⌘S
          // is safe even though restoring is deliberately not a file write.
          if (tab.remote) this.backups.status(tab).protectedText = content;
          tab.restorePending = true;
          tab.scrollTop = 0;
          this.sourceHistories.delete(tab);
          this.loadActiveTabIntoEditor();
          this.renderChrome();
          this.scheduleSaveSession();
          this.showToast(this.t('backup.restored'));
        } finally {
          this.restoring = false;
        }
      },
      openCopy: (title, content) => {
        this.syncActiveTabContentFromEditor();
        const draft = this.createDraftTab(content, this.t('backup.copy', { title }));
        this.tabs.push(draft);
        this.activeTabId = draft.id;
        this.loadActiveTabIntoEditor();
        this.renderChrome();
        this.backups.edited(draft);
        this.scheduleSaveSession();
      },
    });
  }

  private async prepareClose(token: string): Promise<void> {
    if (this.saveSessionTimer) window.clearTimeout(this.saveSessionTimer);
    let success = false;
    try {
      this.syncActiveTabContentFromEditor();
      const contents = this.tabs.map(tab => tab.content);
      const saved = await this.persistSessionNow();
      await this.backups.flush(this.tabs);
      success = saved && !this.restoring && contents.length === this.tabs.length &&
        this.tabs.every((tab, i) => !this.saving.has(tab) && tab.content === contents[i] &&
          (!tab.remote || !this.isDirty(tab) || this.backups.protected(tab)));
    } catch {
      // The native close flow asks before discarding unprotected SSH edits.
      success = false;
    } finally {
      nativeBridge.closePrepared(token, success);
    }
  }

  // ==================== Settings Center ====================

  openSettings(tabName: 'appearance' | 'files' | 'system' | 'about' = 'appearance'): void {
    this.toggleThemePopover(false);
    this.toggleExportPopover(false);
    this.settingsOpen = true;
    this.elSettingsOverlay.classList.remove('hidden');
    this.elBtnSettings.classList.add('active');
    this.selectSettingsTab(tabName);
    this.applyTypographySettings();
    this.elToggleFormatBar.checked = this.formatBarOpen;
    void this.refreshNativeSettings();
  }

  closeSettings(): void {
    if (!this.settingsOpen) return;
    this.settingsOpen = false;
    this.elSettingsOverlay.classList.add('hidden');
    this.elBtnSettings.classList.remove('active');
    this.focusEditor();
  }

  private selectSettingsTab(tabName: string): void {
    this.activeSettingsTab = tabName;
    const titles: Record<string, string> = {
      appearance: this.t('settings.tab.appearance'),
      files: this.t('settings.tab.files'),
      backup: this.t('settings.tab.backup'),
      ssh: this.t('settings.tab.ssh'),
      system: this.t('settings.tab.system'),
      about: this.t('settings.tab.about'),
    };
    this.elSettingsPanelTitle.textContent = titles[tabName] || this.t('settings.title');
    this.elSettingsOverlay.querySelectorAll<HTMLButtonElement>('[data-settings-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.settingsTab === tabName);
    });
    this.elSettingsOverlay.querySelectorAll<HTMLElement>('[data-settings-pane]').forEach((pane) => {
      pane.classList.toggle('hidden', pane.dataset.settingsPane !== tabName);
    });
  }

  private formatDisplayPath(path: string): string {
    if (!path) return this.t('settings.dirUnset');
    return path.replace(/^\/Users\/[^/]+/, '~');
  }

  private renderNativeSettings(info: AppSettingsInfo): void {
    this.nativeSettings = info;
    this.elSettingNotesDir.textContent = this.formatDisplayPath(info.notesDir);
    this.elSettingNotesDir.title = info.notesDir || '';
    this.elSettingPdfDir.textContent = this.formatDisplayPath(info.pdfDir);
    this.elSettingPdfDir.title = info.pdfDir || '';
    this.elSettingDocxDir.textContent = this.formatDisplayPath(info.docxDir);
    this.elSettingDocxDir.title = info.docxDir || '';
    this.elAboutVersion.textContent = this.t('about.version', { v: info.appVersion });
    this.elBrandVersion.textContent = `v${info.appVersion}`;

    if (info.isDefaultMarkdownApp) {
      this.elSettingDefaultDesc.textContent = this.t('settings.defaultAppIsDefault');
      this.elSettingDefaultBadge.classList.remove('hidden');
      this.elBtnSetDefaultApp.textContent = this.t('settings.defaultAppReapply');
      this.elBtnSetDefaultApp.classList.remove('primary');
    } else {
      this.elSettingDefaultDesc.textContent = this.t('settings.defaultAppOther', { name: info.defaultAppName });
      this.elSettingDefaultBadge.classList.add('hidden');
      this.elBtnSetDefaultApp.textContent = this.t('settings.defaultAppSet');
      this.elBtnSetDefaultApp.classList.add('primary');
    }
  }

  private async refreshNativeSettings(): Promise<void> {
    const info = await nativeBridge.getAppSettings();
    this.renderNativeSettings(info);
  }

  private focusEditor(): void {
    if (this.viewMode === 'render') {
      this.mdEditor.focus();
    } else {
      this.elSourceEditor.focus();
    }
  }

  private autoResizeSourceEditor(): void {
    this.elSourceEditor.style.height = 'auto';
    this.elSourceEditor.style.height = `${Math.max(this.elEditorScroll.clientHeight - 120, this.elSourceEditor.scrollHeight)}px`;
  }

  private applyHistory(action: 'undo' | 'redo'): void {
    if (this.viewMode === 'render') {
      this.mdEditor.editor.commands[action]();
    } else if (this.sourceHistories.get(this.getActiveTab())?.move(action, this.elSourceEditor)) {
      this.autoResizeSourceEditor();
      this.handleContentChanged();
    }
  }

  // ==================== Find Bar ====================

  toggleFind(forceState?: boolean): void {
    this.findOpen = forceState ?? !this.findOpen;
    this.elFindBar.classList.toggle('hidden', !this.findOpen);
    this.elBtnFind.classList.toggle('active', this.findOpen);

    if (this.findOpen) {
      this.elFindInput.focus();
      this.elFindInput.select();
      if (this.elFindInput.value) {
        this.runSearch(0);
      } else {
        this.elFindCount.textContent = '0 / 0';
      }
    } else {
      this.mdEditor.setSearch('', 0);
      this.focusEditor();
    }
  }

  private runSearch(index: number): void {
    const query = this.elFindInput.value;
    if (!query) {
      this.mdEditor.setSearch('', 0);
      this.elFindCount.textContent = '0 / 0';
      return;
    }

    if (this.viewMode === 'render') {
      const res = this.mdEditor.setSearch(query, index);
      this.findIndex = res.current > 0 ? res.current - 1 : 0;
      this.elFindCount.textContent = `${res.current} / ${res.total}`;
    } else {
      const text = this.elSourceEditor.value.toLowerCase();
      const q = query.toLowerCase();
      const matches: number[] = [];
      let pos = text.indexOf(q);
      while (pos !== -1) {
        matches.push(pos);
        pos = text.indexOf(q, pos + Math.max(1, q.length));
      }
      if (matches.length === 0) {
        this.elFindCount.textContent = '0 / 0';
        return;
      }
      this.findIndex = ((index % matches.length) + matches.length) % matches.length;
      const start = matches[this.findIndex];
      this.elSourceEditor.setSelectionRange(start, start + query.length);
      this.elFindCount.textContent = `${this.findIndex + 1} / ${matches.length}`;
    }
  }

  // ==================== Rendering Chrome ====================

  private renderChrome(): void {
    this.renderTabs();
    this.renderSidebarFiles();
    this.updateOutline();
    this.updateStatusBar();
  }

  private renderTabs(): void {
    this.elTabsStrip.innerHTML = '';
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      const isActive = tab.id === this.activeTabId;
      const dirty = this.isDirty(tab);

      const el = document.createElement('div');
      el.className = `tab-item${isActive ? ' active' : ''}`;
      el.role = 'tab';
      el.dataset.tabId = tab.id;
      const tooltipPath = tab.remote
        ? `SSH ${tab.remote.hostAlias}:${tab.remote.remotePath}`
        : tab.filePath || tab.title;
      el.title = this.tabs.length > 1 ? `${tooltipPath}（拖出标签栏可打开新窗口）` : tooltipPath;

      const indicator = dirty ? `<span class="tab-dot" title="未保存"></span>` : ICON_FILE;
      const remoteBadge = tab.remote ? `<span class="tab-remote-badge"></span>` : '';
      el.innerHTML = `${indicator}${remoteBadge}<span class="tab-title"></span><button class="tab-close" title="关闭标签 (⌘W)">${ICON_CLOSE}</button>`;
      if (tab.remote) {
        const { hostId, hostAlias } = tab.remote;
        const phase = this.monitor.phase(hostId);
        const badge = el.querySelector<HTMLElement>('.tab-remote-badge')!;
        badge.textContent = hostAlias;
        badge.title = this.connectionLabel(hostId);
        if (phase !== 'online') {
          badge.classList.add(phase === 'connecting' ? 'connecting' : 'offline');
          badge.textContent = (phase === 'connecting' ? '… ' : '⊘ ') + hostAlias;
        }
        if (this.external.has(tab)) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'tab-change ' + (dirty ? 'conflict' : 'external');
          button.textContent = dirty ? '⚠' : '↻';
          button.title = this.external.get(tab)?.error || (this.language === 'en' ? 'External changes' : '文件已被外部修改');
          button.setAttribute('aria-label', button.title);
          button.addEventListener('mousedown', e => e.stopPropagation());
          button.onclick = e => {
            e.stopPropagation();
            this.selectTab(tab.id);
            void this.promptExternal(tab, true);
          };
          badge.after(button);
        }
      }
      el.querySelector('.tab-title')!.textContent = tab.title;

      let suppressedClick = false;
      el.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest('.tab-close')) return;
        this.beginTabDrag(tab, el, e, () => {
          suppressedClick = true;
        });
      });

      el.addEventListener('click', () => {
        if (suppressedClick) {
          suppressedClick = false;
          return;
        }
        this.selectTab(tab.id);
      });

      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.openTabContextMenu(tab.id, e.clientX, e.clientY);
      });

      el.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void this.closeTab(tab.id);
        }
      });

      el.querySelector('.tab-close')!.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.closeTab(tab.id);
      });

      this.elTabsStrip.appendChild(el);
    }
  }

  private beginTabDrag(tab: NoteTab, el: HTMLElement, startEvent: MouseEvent, onDragged: () => void): void {
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const stripRect = this.elTabsStrip.getBoundingClientRect();
    const stripCenterY = stripRect.top + stripRect.height / 2;
    let dragging = false;
    let willDetach = false;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) < 7) return;

      if (!dragging) {
        dragging = true;
        onDragged();
        this.closeTabContextMenu();
        el.classList.add('is-dragging');
        this.elTabDragTitle.textContent = tab.title;
        this.elTabDragGhost.classList.remove('hidden');
      }

      this.elTabDragGhost.style.left = `${ev.clientX}px`;
      this.elTabDragGhost.style.top = `${ev.clientY}px`;

      const verticalDist = Math.abs(ev.clientY - stripCenterY);
      const outsideWindow =
        ev.clientY < 0 || ev.clientY > window.innerHeight || ev.clientX < 0 || ev.clientX > window.innerWidth;
      willDetach = this.tabs.length > 1 && (verticalDist > 42 || outsideWindow);

      this.elTabDragGhost.classList.toggle('will-detach', willDetach);
      this.elTabDragHint.classList.toggle('hidden', !willDetach);

      // Reorder tabs smoothly when dragging horizontally inside the tab bar
      if (!willDetach && this.tabs.length > 1) {
        const currentIdx = this.tabs.findIndex((t) => t.id === tab.id);
        if (currentIdx === -1) return;
        const tabNodes = Array.from(this.elTabsStrip.querySelectorAll<HTMLElement>('.tab-item'));
        for (let i = 0; i < tabNodes.length; i++) {
          if (i === currentIdx) continue;
          const r = tabNodes[i].getBoundingClientRect();
          const mid = r.left + r.width / 2;
          if ((i < currentIdx && ev.clientX < mid) || (i > currentIdx && ev.clientX > mid)) {
            const [moved] = this.tabs.splice(currentIdx, 1);
            this.tabs.splice(i, 0, moved);
            this.renderTabs();
            const movedEl = this.elTabsStrip.querySelector<HTMLElement>(`[data-tab-id="${tab.id}"]`);
            movedEl?.classList.add('is-dragging');
            this.renderSidebarFiles();
            this.scheduleSaveSession();
            break;
          }
        }
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (!dragging) return;

      this.elTabDragGhost.classList.add('hidden');
      this.elTabDragGhost.classList.remove('will-detach');
      this.elTabsStrip.querySelectorAll('.is-dragging').forEach((n) => n.classList.remove('is-dragging'));

      if (willDetach) {
        this.detachTabToNewWindow(tab.id);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  private openTabContextMenu(tabId: string, clientX: number, clientY: number): void {
    this.contextMenuTabId = tabId;
    const canMulti = this.tabs.length > 1;
    this.elCtxDetachTab.disabled = !canMulti;
    this.elCtxCloseOthers.disabled = !canMulti;

    const menuW = 172;
    const menuH = 148;
    const x = Math.min(clientX, window.innerWidth - menuW - 8);
    const y = Math.min(clientY, window.innerHeight - menuH - 8);
    this.elTabContextMenu.style.left = `${Math.max(8, x)}px`;
    this.elTabContextMenu.style.top = `${Math.max(8, y)}px`;
    this.elTabContextMenu.classList.remove('hidden');
  }

  private closeTabContextMenu(): void {
    if (!this.contextMenuTabId) return;
    this.contextMenuTabId = null;
    this.elTabContextMenu.classList.add('hidden');
  }

  private renderSidebarFiles(): void {
    this.elFilesCount.textContent = String(this.tabs.length);
    this.elFilesList.innerHTML = '';
    for (const tab of this.tabs) {
      const isActive = tab.id === this.activeTabId;
      const item = document.createElement('div');
      item.className = `nav-item${isActive ? ' active' : ''}`;
      item.title = tab.filePath || tab.title;

      const label = document.createElement('span');
      label.className = 'nav-item-text';
      label.textContent = tab.title;
      item.appendChild(label);

      if (tab.remote) {
        const badge = document.createElement('span');
        badge.className = 'draft-badge';
        badge.textContent = tab.remote.hostAlias;
        item.appendChild(badge);
      } else if (tab.isDraft) {
        const badge = document.createElement('span');
        badge.className = 'draft-badge';
        badge.textContent = '草稿';
        item.appendChild(badge);
      }

      item.addEventListener('click', () => this.selectTab(tab.id));
      this.elFilesList.appendChild(item);
    }
  }

  private extractOutlineFromSource(markdown: string): OutlineItem[] {
    const items: OutlineItem[] = [];
    const lines = markdown.split('\n');
    let inFence = false;
    let offset = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^```/.test(line.trim())) {
        inFence = !inFence;
      } else if (!inFence) {
        const m = line.match(/^(#{1,4})\s+(.+)$/);
        if (m) {
          items.push({
            id: `src-${i}`,
            level: m[1].length,
            text: m[2].trim(),
            pos: offset,
          });
        }
      }
      offset += line.length + 1;
    }
    return items;
  }

  private updateOutline(): void {
    const tab = this.getActiveTab();
    const items =
      this.viewMode === 'render' ? this.mdEditor.extractOutline() : this.extractOutlineFromSource(tab.content);

    this.elOutlineList.innerHTML = '';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nav-empty';
      empty.textContent = this.t('sidebar.noOutline');
      this.elOutlineList.appendChild(empty);
      return;
    }

    if (!this.activeOutlineId || !items.some((i) => i.id === this.activeOutlineId)) {
      this.activeOutlineId = items[0].id;
    }

    let hiddenBelowLevel: number | null = null;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (hiddenBelowLevel !== null) {
        if (item.level > hiddenBelowLevel) continue;
        hiddenBelowLevel = null;
      }

      const next = items[i + 1];
      const hasChildren = Boolean(next && next.level > item.level);
      const key = `${item.level}:${item.text}:${i}`;
      const isNodeCollapsed = hasChildren && this.collapsedOutlineKeys.has(key);
      if (isNodeCollapsed) {
        hiddenBelowLevel = item.level;
      }

      const el = document.createElement('div');
      el.className = `nav-item level-${Math.min(4, item.level)}${item.id === this.activeOutlineId ? ' active' : ''}`;
      el.title = item.text;

      if (hasChildren) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = `outline-toggle${isNodeCollapsed ? ' is-collapsed' : ''}`;
        toggle.title = isNodeCollapsed ? '展开子标题' : '折叠子标题';
        toggle.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
        toggle.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.collapsedOutlineKeys.has(key)) {
            this.collapsedOutlineKeys.delete(key);
          } else {
            this.collapsedOutlineKeys.add(key);
          }
          this.updateOutline();
        });
        el.appendChild(toggle);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'outline-spacer';
        el.appendChild(spacer);
      }

      const text = document.createElement('span');
      text.className = 'nav-item-text';
      text.textContent = item.text;
      el.appendChild(text);

      el.addEventListener('click', () => {
        this.activeOutlineId = item.id;
        this.updateOutline();
        if (this.viewMode === 'render') {
          this.mdEditor.scrollToPos(item.pos);
        } else {
          this.elSourceEditor.focus();
          this.elSourceEditor.setSelectionRange(item.pos, item.pos);
        }
      });

      this.elOutlineList.appendChild(el);
    }
  }

  private countWordsFromPlain(text: string): number {
    const plain = text.trim();
    if (!plain) return 0;
    const cjk = (plain.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    const latin = (plain.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
    return cjk + latin;
  }

  private countWordsFromMarkdown(markdown: string): number {
    const plain = markdown
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*/g, ''))
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[#>*_`~|\-\[\]()]/g, ' ');
    return this.countWordsFromPlain(plain);
  }

  private updateStatusBar(): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    const dirty = this.isDirty(tab);
    this.updateBackupStatus(tab);

    this.elStatusDot.classList.toggle('saved', !dirty && !tab.isDraft);
    if (tab.remote) {
      this.elStatusPath.textContent = dirty
        ? `SSH · ${tab.remote.hostAlias}:${tab.remote.remotePath} · ${this.t('status.unsaved')}`
        : `SSH · ${tab.remote.hostAlias}:${tab.remote.remotePath} · ${this.t('status.saved')}`;
      if (this.monitor.phase(tab.remote.hostId) !== 'online' || tab.awaitingRemote) {
        this.elStatusDot.classList.remove('saved');
        this.elStatusPath.textContent = 'SSH · ' + tab.remote.hostAlias + ' · ' + this.connectionLabel(tab.remote.hostId)
          + (dirty ? ' · ' + this.t('status.unsaved') : '');
      }
    } else if (tab.filePath) {
      const compactPath = tab.filePath.replace(/^\/Users\/[^/]+/, '~');
      this.elStatusPath.textContent = dirty
        ? `${compactPath} · ${this.t('status.unsaved')}`
        : `${compactPath} · ${this.t('status.saved')}`;
    } else {
      this.elStatusPath.textContent = this.t('status.draft');
    }
    this.updateLiveWatchUI();
    const words =
      this.viewMode === 'render'
        ? this.countWordsFromPlain(this.mdEditor.getPlainText())
        : this.countWordsFromMarkdown(tab.content);
    this.elStatusWords.textContent = this.t('status.words', { n: words });
  }

  private updateTableBar(): void {
    const show = this.viewMode === 'render' && this.mdEditor.isInTable();
    this.elTableBar.classList.toggle('hidden', !show);
  }

  // ==================== Event Bindings ====================

  private bindEvents(): void {
    document.getElementById('btn-history')!.onclick = () => this.openHistory();
    document.getElementById('backup-status')!.onclick = () => this.openHistory();
    // Window drag / double-click zoom on empty titlebar areas
    this.elTitlebar.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button, .tab-item, input')) return;
      if (e.button === 0 && e.detail === 1) {
        nativeBridge.startWindowDrag();
      }
    });
    this.elTitlebar.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button, .tab-item, input')) return;
      nativeBridge.toggleWindowZoom();
    });

    this.elBtnSidebar.addEventListener('click', () => this.toggleSidebar());
    document.getElementById('btn-sidebar-collapse')!.addEventListener('click', () => this.toggleSidebar());
    this.elBtnSidebarPeek.addEventListener('click', () => this.toggleSidebar());
    this.elBtnFocusMode.addEventListener('click', () => this.toggleImmersiveMode());
    this.elBtnToggleOutline.addEventListener('click', () => {
      this.outlineCollapsed = !this.outlineCollapsed;
      this.applySectionStates();
      this.scheduleSaveSession();
    });
    this.elBtnToggleFiles.addEventListener('click', () => {
      this.filesCollapsed = !this.filesCollapsed;
      this.applySectionStates();
      this.scheduleSaveSession();
    });
    this.elBtnExport.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleExportPopover();
    });
    document.getElementById('btn-export-docx')!.addEventListener('click', () => {
      this.toggleExportPopover(false);
      void this.exportActiveTabDocx();
    });
    document.getElementById('btn-export-pdf-opt')!.addEventListener('click', () => {
      this.toggleExportPopover(false);
      void this.exportActiveTabPdf();
    });
    this.elBtnFormatPainter.addEventListener('mousedown', (e) => e.preventDefault());
    this.elBtnFormatPainter.addEventListener('click', (e) => this.handleFormatPainterButtonClick(e));
    this.elBtnPanelFormatPainter.addEventListener('mousedown', (e) => e.preventDefault());
    this.elBtnPanelFormatPainter.addEventListener('click', (e) => this.handleFormatPainterButtonClick(e));
    this.elEditorMount.addEventListener('mouseup', (e) => {
      if (e.button !== 0 || this.formatPainterMode === 'off' || !this.copiedFormat || this.viewMode !== 'render') {
        return;
      }
      if (e.target instanceof Element && e.target.closest('.code-card-header, .image-handle, .heading-fold-btn, .heading-fold-pill, .math-inline, .math-block')) {
        return;
      }
      const modeAtMouseUp = this.formatPainterMode;
      const fmtToApply = this.copiedFormat;
      window.setTimeout(() => {
        if (this.formatPainterMode === 'off' || this.viewMode !== 'render') return;
        const applied = this.mdEditor.applyFormat(fmtToApply);
        if (applied) {
          this.updateFormatBarState();
          if (modeAtMouseUp === 'single') {
            this.deactivateFormatPainter(false);
          }
        }
      }, 0);
    });
    this.elBtnFormatBar.addEventListener('click', () => this.toggleFormatBar());
    document.getElementById('btn-format-close')!.addEventListener('click', () => this.toggleFormatBar(false));

    this.elFormatBar.querySelectorAll<HTMLButtonElement>('[data-fmt]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        switch (btn.dataset.fmt) {
          case 'bold': this.mdEditor.toggleBold(); break;
          case 'italic': this.mdEditor.toggleItalic(); break;
          case 'underline': this.mdEditor.toggleUnderline(); break;
          case 'strike': this.mdEditor.toggleStrike(); break;
        }
        this.updateFormatBarState();
      });
    });

    const clearFmtBtn = document.getElementById('btn-clear-format')!;
    clearFmtBtn.addEventListener('mousedown', (e) => e.preventDefault());
    clearFmtBtn.addEventListener('click', () => {
      this.mdEditor.clearFormatting();
      this.updateFormatBarState();
    });

    document.getElementById('btn-new-tab')!.addEventListener('click', () => this.newTab());
    document.getElementById('btn-sidebar-new')!.addEventListener('click', () => this.newTab());
    this.elBtnFind.addEventListener('click', () => this.toggleFind());
    this.elBtnTheme.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleThemePopover();
    });
    this.elBtnSettings.addEventListener('click', () => {
      if (this.settingsOpen) this.closeSettings();
      else this.openSettings('appearance');
    });
    document.getElementById('btn-settings-close')!.addEventListener('click', () => this.closeSettings());
    this.elSettingsOverlay.addEventListener('mousedown', (e) => {
      if (e.target === this.elSettingsOverlay) this.closeSettings();
    });
    this.elSettingsOverlay.querySelectorAll<HTMLButtonElement>('[data-settings-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.settingsTab) this.selectSettingsTab(btn.dataset.settingsTab);
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-language button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.language as AppLanguage | undefined;
        if (!val || val === this.language) return;
        this.language = val;
        this.applyLanguage();
        this.scheduleSaveSession();
        nativeBridge.broadcastPrefs({ language: val });
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-font-size button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.fontSize as EditorFontSize | undefined;
        if (!val) return;
        this.fontSize = val;
        this.applyTypographySettings();
        this.scheduleSaveSession();
        nativeBridge.broadcastPrefs({ fontSize: val });
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-editor-width button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.editorWidth as EditorWidth | undefined;
        if (!val) return;
        this.editorWidth = val;
        this.applyTypographySettings();
        this.scheduleSaveSession();
        nativeBridge.broadcastPrefs({ editorWidth: val });
      });
    });

    this.elToggleFormatBar.addEventListener('change', () => {
      this.toggleFormatBar(this.elToggleFormatBar.checked);
    });

    this.elToggleAutoSave.addEventListener('change', () => {
      this.autoSaveFiles = this.elToggleAutoSave.checked;
      this.scheduleSaveSession();
      nativeBridge.broadcastPrefs({ autoSaveFiles: this.autoSaveFiles });
    });

    this.elToggleDocxIndent.addEventListener('change', () => {
      this.docxFirstLineIndent = this.elToggleDocxIndent.checked;
      this.scheduleSaveSession();
      nativeBridge.broadcastPrefs({ docxFirstLineIndent: this.docxFirstLineIndent });
    });

    this.elToggleDocxStripColors.addEventListener('change', () => {
      this.docxStripColors = this.elToggleDocxStripColors.checked;
      this.scheduleSaveSession();
      nativeBridge.broadcastPrefs({ docxStripColors: this.docxStripColors });
    });

    // Tab context menu actions
    this.elCtxDetachTab.addEventListener('click', () => {
      const id = this.contextMenuTabId;
      this.closeTabContextMenu();
      if (id) this.detachTabToNewWindow(id);
    });
    document.getElementById('ctx-new-window')!.addEventListener('click', () => {
      this.closeTabContextMenu();
      nativeBridge.newWindow();
    });
    document.getElementById('ctx-close-tab')!.addEventListener('click', () => {
      const id = this.contextMenuTabId;
      this.closeTabContextMenu();
      if (id) void this.closeTab(id);
    });
    this.elCtxCloseOthers.addEventListener('click', () => {
      const id = this.contextMenuTabId;
      this.closeTabContextMenu();
      if (id) void this.closeOtherTabs(id);
    });
    document.addEventListener('mousedown', (e) => {
      if (!this.contextMenuTabId) return;
      if (!(e.target instanceof Element && e.target.closest('#tab-context-menu'))) {
        this.closeTabContextMenu();
      }
    });

    document.getElementById('btn-open-notes-dir')!.addEventListener('click', () => {
      if (this.nativeSettings?.notesDir) nativeBridge.openFolder(this.nativeSettings.notesDir);
    });
    document.getElementById('btn-change-notes-dir')!.addEventListener('click', async () => {
      const path = await nativeBridge.chooseNotesDir();
      if (path) {
        await this.refreshNativeSettings();
        this.showToast('已更新默认笔记保存目录');
      }
    });
    document.getElementById('btn-open-pdf-dir')!.addEventListener('click', () => {
      if (this.nativeSettings?.pdfDir) nativeBridge.openFolder(this.nativeSettings.pdfDir);
    });
    document.getElementById('btn-change-pdf-dir')!.addEventListener('click', async () => {
      const path = await nativeBridge.choosePdfDir();
      if (path) {
        await this.refreshNativeSettings();
        this.showToast('已更新默认 PDF 导出目录');
      }
    });
    document.getElementById('btn-open-docx-dir')!.addEventListener('click', () => {
      if (this.nativeSettings?.docxDir) nativeBridge.openFolder(this.nativeSettings.docxDir);
    });
    document.getElementById('btn-change-docx-dir')!.addEventListener('click', async () => {
      const path = await nativeBridge.chooseDocxDir();
      if (path) {
        await this.refreshNativeSettings();
        this.showToast('已更新默认 Word 导出目录');
      }
    });
    this.elBtnSetDefaultApp.addEventListener('click', async () => {
      const res = await nativeBridge.setDefaultMarkdownApp();
      if (res) {
        this.renderNativeSettings(res);
        this.showToast(res.ok ? '已将 7note 设为默认 Markdown 编辑器' : `设置失败：${res.error || '未知错误'}`);
      }
    });
    document.addEventListener('mousedown', (e) => {
      if (this.themePopoverOpen && !(e.target instanceof Element && e.target.closest('#theme-popover, #btn-theme'))) {
        this.toggleThemePopover(false);
      }
      if (this.exportPopoverOpen && !(e.target instanceof Element && e.target.closest('#export-popover, #btn-export'))) {
        this.toggleExportPopover(false);
      }
      if (this.sshPopoverOpen && !(e.target instanceof Element && e.target.closest('#ssh-host-popover, #btn-ssh-host-picker'))) {
        this.toggleSshHostPopover(false);
      }
    });

    // Remote SSH bindings
    this.elSegSidebarSource.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const src = btn.dataset.source as 'local' | 'remote' | undefined;
        if (src) this.setSidebarSource(src);
      });
    });
    this.elBtnSshHostPicker.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.toggleSshHostPopover();
    });
    this.elBtnSshRefresh.addEventListener('click', () => {
      if (this.activeSshHostId) {
        this.monitor.refresh(this.activeSshHostId);
        void this.resumeHostTabs(this.activeSshHostId);
        const tab = this.getActiveTab();
        if (tab?.remote && !this.monitor.settings.images) void this.monitor.refreshImages(tab);
        void this.loadSshDirectory(this.activeSshDir);
      } else {
        void this.refreshSshHosts();
      }
    });
    this.elBtnSshAdd.addEventListener('click', () => this.openSshAddModal());
    this.elBtnSshPopAdd.addEventListener('click', () => {
      this.toggleSshHostPopover(false);
      this.openSshAddModal();
    });
    this.elBtnSshUp.addEventListener('click', () => {
      if (!this.activeSshHostId) return;
      const parent = this.parentRemoteDir(this.activeSshDir);
      void this.loadSshDirectory(parent);
    });
    this.elBtnSshPinCur.addEventListener('click', () => {
      if (!this.activeSshHostId) return;
      void this.togglePinCurrentSshDir();
    });
    this.elBtnSshNewMd.addEventListener('click', () => {
      if (!this.activeSshHostId) return;
      void this.createNewRemoteMarkdown();
    });
    document.getElementById('btn-ssh-modal-close')!.addEventListener('click', () => this.closeSshModal());
    document.getElementById('btn-ssh-add-cancel')!.addEventListener('click', () => this.closeSshModal());
    document.getElementById('btn-ssh-pw-cancel')!.addEventListener('click', () => this.closeSshModal());
    this.elSshModalOverlay.addEventListener('mousedown', (e) => {
      if (e.target === this.elSshModalOverlay) this.closeSshModal();
    });
    this.elSshAddForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submitSshAddForm();
    });
    this.elSshPwForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submitSshPwForm();
    });
    this.elBtnLiveWatch.addEventListener('click', () => this.toggleLiveWatch());

    // Auto-update & About GitHub bindings
    this.elBtnCheckUpdates.addEventListener('click', () => void this.checkForUpdates(true));
    document.getElementById('btn-open-github')!.addEventListener('click', () => {
      nativeBridge.openExternalUrl('https://github.com/Sherry0010/7note');
    });
    document.getElementById('btn-update-close')!.addEventListener('click', () => this.closeUpdateModal());
    this.elBtnUpdateLater.addEventListener('click', () => this.closeUpdateModal());
    this.elUpdateModalOverlay.addEventListener('mousedown', (e) => {
      if (e.target === this.elUpdateModalOverlay) this.closeUpdateModal();
    });
    this.elBtnUpdateInstall.addEventListener('click', () => void this.startInstallUpdate());
    this.elModeRender.addEventListener('click', () => this.setViewMode('render'));
    this.elModeSource.addEventListener('click', () => this.setViewMode('source'));

    this.elSourceEditor.addEventListener('compositionstart', () => {
      // A single IME composition may produce many intermediate input events.
      this.sourceHistories.get(this.getActiveTab())?.rememberSelection(this.elSourceEditor, true);
    });
    this.elSourceEditor.addEventListener('beforeinput', (e) => {
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        e.preventDefault();
        this.applyHistory(e.inputType === 'historyUndo' ? 'undo' : 'redo');
      } else if (!e.isComposing) {
        this.sourceHistories.get(this.getActiveTab())?.rememberSelection(this.elSourceEditor);
      }
    });
    this.elSourceEditor.addEventListener('input', (e) => {
      const input = e as InputEvent;
      this.sourceHistories.get(this.getActiveTab())?.record(
        this.elSourceEditor, input.isComposing ? 'insertCompositionText' : input.inputType,
      );
      this.autoResizeSourceEditor();
      this.handleContentChanged();
    });

    // Tab indentation in source mode
    this.elSourceEditor.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const history = this.sourceHistories.get(this.getActiveTab());
        history?.rememberSelection(this.elSourceEditor);
        const start = this.elSourceEditor.selectionStart;
        const end = this.elSourceEditor.selectionEnd;
        const val = this.elSourceEditor.value;
        this.elSourceEditor.value = `${val.slice(0, start)}  ${val.slice(end)}`;
        this.elSourceEditor.selectionStart = this.elSourceEditor.selectionEnd = start + 2;
        history?.record(this.elSourceEditor, 'indent');
        this.handleContentChanged();
      }
    });

    // Find bar interactions
    this.elFindInput.addEventListener('input', () => this.runSearch(0));
    this.elFindInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.runSearch(this.findIndex + (e.shiftKey ? -1 : 1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.toggleFind(false);
      }
    });
    document.getElementById('find-prev')!.addEventListener('click', () => this.runSearch(this.findIndex - 1));
    document.getElementById('find-next')!.addEventListener('click', () => this.runSearch(this.findIndex + 1));
    document.getElementById('find-close')!.addEventListener('click', () => this.toggleFind(false));

    // Contextual table actions
    this.elTableBar.querySelectorAll<HTMLButtonElement>('[data-table-cmd]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        const cmd = btn.dataset.tableCmd;
        if (cmd) this.mdEditor.runTableCommand(cmd);
      });
    });

    // Click empty area below prose to focus editor
    this.elEditorScroll.addEventListener('click', (e) => {
      if (e.target === this.elEditorScroll) {
        this.focusEditor();
      }
    });

    // Global keyboard shortcuts (also works in browser preview; native app menu routes to same actions)
    window.addEventListener('keydown', (e) => {
      if (this.prompting) return;
      if (this.history?.isOpen) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === 'Escape') {
        if (this.formatPainterMode !== 'off') {
          e.preventDefault();
          this.deactivateFormatPainter(true);
          return;
        }
        if (this.contextMenuTabId) {
          e.preventDefault();
          this.closeTabContextMenu();
          return;
        }
        if (this.updateModalOpen) {
          e.preventDefault();
          this.closeUpdateModal();
          return;
        }
        if (this.settingsOpen) {
          e.preventDefault();
          this.closeSettings();
          return;
        }
        if (this.sshModalMode !== 'none') {
          e.preventDefault();
          this.closeSshModal();
          return;
        }
        if (this.sshPopoverOpen) {
          e.preventDefault();
          this.toggleSshHostPopover(false);
          return;
        }
        if (this.themePopoverOpen) {
          e.preventDefault();
          this.toggleThemePopover(false);
          return;
        }
        if (this.exportPopoverOpen) {
          e.preventDefault();
          this.toggleExportPopover(false);
          return;
        }
        if (this.findOpen) {
          e.preventDefault();
          this.toggleFind(false);
          return;
        }
      }
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (e.metaKey && e.ctrlKey && e.code === 'KeyH') {
        e.preventDefault();
        this.openHistory();
        return;
      }
      if (e.altKey && !e.shiftKey && e.code === 'KeyS') {
        e.preventDefault();
        this.openHistory(true);
        return;
      }
      if (!e.altKey && (key === 'z' || key === 'y')) {
        // Tiptap handles its own shortcuts first. Don't fall through to page-wide undo.
        if (e.defaultPrevented || e.isComposing) return;
        if (e.target !== this.elSourceEditor && e.target instanceof Element && e.target.matches('input, textarea')) return;
        e.preventDefault();
        this.applyHistory(key === 'y' || e.shiftKey ? 'redo' : 'undo');
        return;
      }
      if (e.altKey && !e.shiftKey && (e.code === 'KeyC' || key === 'c')) {
        e.preventDefault();
        this.activateFormatPainter('single');
      } else if (e.altKey && !e.shiftKey && (e.code === 'KeyV' || key === 'v')) {
        e.preventDefault();
        this.applyCopiedFormatFromShortcut();
      } else if (key === ',' && !e.shiftKey) {
        e.preventDefault();
        if (this.settingsOpen) this.closeSettings();
        else this.openSettings('appearance');
      } else if (key === 't' && !e.shiftKey) {
        e.preventDefault();
        this.newTab();
      } else if (key === 'n' && !e.shiftKey) {
        e.preventDefault();
        nativeBridge.newWindow();
      } else if (key === 'w' && !e.shiftKey) {
        e.preventDefault();
        void this.closeTab();
      } else if (key === 's') {
        e.preventDefault();
        void this.saveActiveTab(e.shiftKey);
      } else if (e.altKey && !e.shiftKey && (e.code === 'KeyE' || key === 'e')) {
        e.preventDefault();
        void this.exportActiveTabDocx();
      } else if (key === 'e' && e.shiftKey) {
        e.preventDefault();
        void this.exportActiveTabPdf();
      } else if (key === 'o' && !e.shiftKey) {
        e.preventDefault();
        void this.openFileDialog();
      } else if (key === 'f' && e.shiftKey) {
        e.preventDefault();
        this.toggleImmersiveMode();
      } else if (key === 'f' && !e.shiftKey) {
        e.preventDefault();
        this.toggleFind(true);
      } else if (key === '/') {
        e.preventDefault();
        this.toggleViewMode();
      } else if (key === '\\') {
        e.preventDefault();
        if (e.altKey) {
          this.toggleFormatBar();
        } else {
          this.toggleSidebar();
        }
      } else if (key === 'l' && e.shiftKey) {
        e.preventDefault();
        if (this.viewMode !== 'render') this.setViewMode('render');
        this.mdEditor.toggleTaskList();
      } else if (key === 'd' && e.shiftKey) {
        e.preventDefault();
        this.toggleTheme();
      } else if (key >= '1' && key <= '9' && !e.shiftKey) {
        const idx = Number(key) - 1;
        if (idx < this.tabs.length) {
          e.preventDefault();
          this.selectTab(this.tabs[idx].id);
        }
      }
    });

    window.addEventListener('beforeunload', () => {
      void this.persistSessionNow();
    });
  }

  // ==================== Remote SSH Workspace ====================

  private setSidebarSource(source: 'local' | 'remote'): void {
    const changed = this.sidebarSource !== source;
    this.sidebarSource = source;
    this.elSegSidebarSource.dataset.active = source;
    this.elSegSidebarSource.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.source === source);
    });
    this.elLocalFilesPane.classList.toggle('hidden', source !== 'local');
    this.elRemoteFilesPane.classList.toggle('hidden', source !== 'remote');
    if (changed) {
      const targetPane = source === 'local' ? this.elLocalFilesPane : this.elRemoteFilesPane;
      targetPane.classList.remove('pane-enter');
      void targetPane.offsetWidth;
      targetPane.classList.add('pane-enter');
    }
    if (source === 'remote') {
      void this.refreshSshHosts();
    } else {
      this.toggleSshHostPopover(false);
    }
  }

  private async refreshSshHosts(): Promise<void> {
    this.sshHosts = await nativeBridge.sshListHosts();
    for (const host of this.sshHosts) {
      if (host.connected && this.monitor.phase(host.id) !== 'connecting') this.monitor.set(host.id, 'online');
    }
    this.renderSshHostBar();
    this.renderSshPins();
    if (this.sshPopoverOpen) {
      this.renderSshHostPopover();
    }
  }

  private getActiveSshHost(): SSHHostInfo | null {
    if (!this.activeSshHostId) return null;
    return this.sshHosts.find((h) => h.id === this.activeSshHostId) ?? null;
  }

  private renderSshHostBar(): void {
    const host = this.getActiveSshHost();
    if (host) {
      this.elSshHostLabel.textContent = host.alias;
      const phase = this.monitor.phase(host.id);
      this.elSshHostLed.classList.toggle('connected', phase === 'online');
      this.elSshHostLed.classList.toggle('connecting', phase === 'connecting');
      this.elSshHostLed.classList.toggle('offline', phase === 'offline' || phase === 'stopped');
      this.elSshHostLed.title = this.connectionLabel(host.id);
    } else {
      this.elSshHostLabel.textContent = this.t('ssh.selectHost');
      this.elSshHostLed.classList.remove('connected', 'connecting', 'offline');
    }
  }

  private async toggleSshHostPopover(forceState?: boolean): Promise<void> {
    const next = forceState ?? !this.sshPopoverOpen;
    if (next) {
      this.toggleThemePopover(false);
      this.toggleExportPopover(false);
      await this.refreshSshHosts();
      this.renderSshHostPopover();
      const rect = this.elBtnSshHostPicker.getBoundingClientRect();
      this.elSshHostPopover.style.left = `${Math.max(10, rect.left)}px`;
      this.elSshHostPopover.style.top = `${Math.min(window.innerHeight - 280, rect.bottom + 6)}px`;
    }
    this.sshPopoverOpen = next;
    this.elSshHostPopover.classList.toggle('hidden', !next);
  }

  private renderSshHostPopover(): void {
    this.elSshHostsList.innerHTML = '';
    if (this.sshHosts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nav-empty';
      empty.textContent = this.t('ssh.noHostHint');
      this.elSshHostsList.appendChild(empty);
      return;
    }

    for (const host of this.sshHosts) {
      const row = document.createElement('div');
      row.className = `ssh-host-row${host.id === this.activeSshHostId ? ' active' : ''}`;

      const led = document.createElement('span');
      led.className = `ssh-led${host.connected ? ' connected' : ''}`;
      row.appendChild(led);

      const meta = document.createElement('div');
      meta.className = 'ssh-host-meta';
      const name = document.createElement('div');
      name.className = 'ssh-host-name';
      name.textContent = host.alias;
      const sub = document.createElement('div');
      sub.className = 'ssh-host-sub';
      const target = `${host.user ? `${host.user}@` : ''}${host.hostName}${host.port !== 22 ? `:${host.port}` : ''}`;
      sub.textContent = host.proxyJump ? `${target} via ${host.proxyJump}` : target;
      meta.appendChild(name);
      meta.appendChild(sub);
      row.appendChild(meta);

      const badges = document.createElement('div');
      badges.className = 'ssh-host-actions';
      const tag = document.createElement('span');
      tag.className = `ssh-host-tag${host.connected ? ' connected' : ''}`;
      tag.textContent = this.monitor.phase(host.id) === 'stopped'
        ? (host.source === 'ssh_config' ? 'config' : 'custom') : this.connectionLabel(host.id);
      badges.appendChild(tag);

      if (host.connected) {
        const disc = document.createElement('button');
        disc.type = 'button';
        disc.className = 'ssh-row-btn';
        disc.title = '断开连接';
        disc.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
        disc.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.disconnectSshHost(host);
        });
        badges.appendChild(disc);
      } else if (host.source === 'custom') {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'ssh-row-btn';
        del.title = '删除主机';
        del.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          this.monitor.set(host.id, 'stopped');
          const res = await nativeBridge.sshRemoveHost(host.id);
          if (res.hosts) this.sshHosts = res.hosts;
          if (this.activeSshHostId === host.id) {
            this.activeSshHostId = null;
            this.sshEntries = [];
            this.elSshPathBar.classList.add('hidden');
            this.elSshPinsRow.classList.add('hidden');
            this.renderSshTree();
          }
          this.renderSshHostBar();
          this.renderSshHostPopover();
        });
        badges.appendChild(del);
      }

      row.appendChild(badges);
      row.addEventListener('click', () => {
        void this.toggleSshHostPopover(false);
        void this.connectToSshHost(host.id);
      });
      this.elSshHostsList.appendChild(row);
    }
  }

  private async disconnectSshHost(host: SSHHostInfo): Promise<void> {
    this.monitor.set(host.id, 'stopped');
    await nativeBridge.sshDisconnect(host.id);
    this.showToast(this.t('ssh.disconnected', { host: host.alias }));
    if (this.activeSshHostId === host.id) {
      this.activeSshHostId = null;
      this.sshEntries = [];
      this.elSshPathBar.classList.add('hidden');
      this.elSshPinsRow.classList.add('hidden');
      this.renderSshTree();
    }
    await this.refreshSshHosts();
  }

  private async connectToSshHost(hostId: string, password?: string, saveToKeychain = true): Promise<void> {
    const host = this.sshHosts.find((h) => h.id === hostId);
    const alias = host?.alias || hostId;
    if (hostId !== this.activeSshHostId) {
      this.directoryRequest++;
      this.activeSshDir = '~';
      this.sshEntries = [];
      this.elSshPathBar.classList.add('hidden');
      this.elSshPinsRow.classList.add('hidden');
      this.elBtnSshRefresh.classList.remove('spinning');
      this.renderSshTree();
    }
    this.activeSshHostId = hostId;
    this.monitor.set(hostId, 'connecting');
    this.elSshHostLabel.textContent = alias;
    this.elSshHostLed.classList.remove('connected');
    this.elSshHostLed.classList.add('connecting');
    this.showToast(this.t('ssh.connecting', { host: alias }));

    const res = await nativeBridge.sshConnect({ hostId, password, saveToKeychain });
    if (this.monitor.phase(hostId) !== 'connecting') return;
    this.monitor.set(hostId, res.connected ? 'online' : 'stopped');
    if (this.activeSshHostId !== hostId) return;
    this.elSshHostLed.classList.remove('connecting');

    if (res.needsPassword) {
      this.openSshPasswordModal(hostId);
      return;
    }

    if (!res.connected) {
      this.elSshHostLed.classList.remove('connected');
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'Unknown error' }));
      return;
    }

    await this.refreshSshHosts();
    if (this.activeSshHostId !== hostId) return;
    this.showToast(this.t('ssh.connectOk', { host: alias }));
    const refreshed = this.getActiveSshHost();
    const startDir =
      refreshed?.defaultPath && refreshed.defaultPath !== '~'
        ? refreshed.defaultPath
        : res.homeDir || '~';
    await this.loadSshDirectory(startDir);
  }

  private async loadSshDirectory(dirPath: string): Promise<void> {
    if (!this.activeSshHostId) return;
    const request = ++this.directoryRequest;
    this.elBtnSshRefresh.classList.add('spinning');

    const id = this.activeSshHostId;
    const res = await nativeBridge.sshListDir(id, dirPath);
    if (request !== this.directoryRequest) return;
    this.elBtnSshRefresh.classList.remove('spinning');

    if (this.activeSshHostId !== id) return;
    if (!res.ok) {
      this.monitor.verify(id);
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'List failed' }));
      return;
    }

    this.activeSshDir = res.path || dirPath;
    this.sshEntries = res.entries || [];
    this.elSshPathBar.classList.remove('hidden');
    this.elSshCurPath.textContent = this.compactRemotePath(this.activeSshDir);
    this.elSshCurPath.title = this.activeSshDir;
    this.renderSshPins();
    this.renderSshTree();
  }

  private parentRemoteDir(dirPath: string): string {
    const clean = dirPath.replace(/\/+$/, '');
    if (!clean || clean === '/' || clean === '~') return '/';
    const idx = clean.lastIndexOf('/');
    return idx <= 0 ? '/' : clean.slice(0, idx);
  }

  private compactRemotePath(path: string): string {
    if (path.length <= 28) return path;
    const parts = path.split('/').filter(Boolean);
    if (parts.length <= 2) return path;
    return `…/${parts.slice(-2).join('/')}`;
  }

  private renderSshPins(): void {
    const host = this.getActiveSshHost();
    const pins = host?.pinnedDirs || [];
    const isPinnedCur = pins.includes(this.activeSshDir);
    this.elBtnSshPinCur.classList.toggle('pinned', isPinnedCur);
    this.elBtnSshPinCur.title = isPinnedCur ? '取消收藏当前目录' : '收藏当前目录';

    this.elSshPinsRow.innerHTML = '';
    if (!host || pins.length === 0) {
      this.elSshPinsRow.classList.add('hidden');
      return;
    }
    this.elSshPinsRow.classList.remove('hidden');
    for (const dir of pins) {
      const chip = document.createElement('div');
      chip.className = `ssh-pin-chip${dir === this.activeSshDir ? ' active' : ''}`;
      chip.title = dir;

      const labelBtn = document.createElement('button');
      labelBtn.type = 'button';
      labelBtn.className = 'ssh-pin-jump';
      const base = dir === '~' ? '~' : dir.split('/').filter(Boolean).pop() || '/';
      labelBtn.innerHTML = `<svg class="ssh-pin-star" width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg><span></span>`;
      labelBtn.querySelector('span')!.textContent = base;
      labelBtn.addEventListener('click', () => void this.loadSshDirectory(dir));
      chip.appendChild(labelBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ssh-pin-del';
      delBtn.title = '移除收藏';
      delBtn.innerHTML = `<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.togglePinSshDir(dir);
      });
      chip.appendChild(delBtn);

      this.elSshPinsRow.appendChild(chip);
    }
  }

  private async togglePinCurrentSshDir(): Promise<void> {
    if (!this.activeSshDir) return;
    await this.togglePinSshDir(this.activeSshDir);
  }

  private async togglePinSshDir(dirPath: string): Promise<void> {
    if (!this.activeSshHostId || !dirPath) return;
    const res = await nativeBridge.sshTogglePin(this.activeSshHostId, dirPath);
    if (res.ok) {
      const host = this.getActiveSshHost();
      if (host && res.pinnedDirs) {
        host.pinnedDirs = res.pinnedDirs;
      }
      this.renderSshPins();
    }
  }

  private renderSshTree(): void {
    this.elSshTreeList.innerHTML = '';
    if (!this.activeSshHostId) {
      const empty = document.createElement('div');
      empty.className = 'nav-empty';
      empty.textContent = this.t('ssh.noHostHint');
      this.elSshTreeList.appendChild(empty);
      return;
    }

    if (this.sshEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nav-empty';
      empty.textContent = this.t('ssh.emptyDir');
      this.elSshTreeList.appendChild(empty);
      return;
    }

    const activeTab = this.getActiveTab();
    for (const entry of this.sshEntries) {
      const isActiveFile =
        !entry.isDir &&
        activeTab?.remote?.hostId === this.activeSshHostId &&
        activeTab?.remote?.remotePath === entry.path;

      const row = document.createElement('div');
      row.className = `ssh-tree-item${entry.isDir ? ' is-dir' : ''}${isActiveFile ? ' active' : ''}`;
      row.title = entry.path;

      const icon = document.createElement('span');
      icon.className = 'ssh-tree-icon';
      icon.innerHTML = entry.isDir
        ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`
        : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
      row.appendChild(icon);

      const label = document.createElement('span');
      label.className = 'nav-item-text';
      label.textContent = entry.name;
      row.appendChild(label);

      row.addEventListener('click', () => {
        if (entry.isDir) {
          void this.loadSshDirectory(entry.path);
        } else {
          void this.openRemoteMarkdownFile(entry);
        }
      });
      this.elSshTreeList.appendChild(row);
    }
  }

  private async openRemoteMarkdownFile(entry: SSHDirEntry): Promise<void> {
    const hostId = this.activeSshHostId;
    if (!hostId) return;
    const host = this.getActiveSshHost();
    const hostAlias = host?.alias || hostId;

    const existing = this.tabs.find(
      (t) => t.remote?.hostId === hostId && t.remote?.remotePath === entry.path,
    );
    if (existing) {
      this.selectTab(existing.id);
      if (existing.awaitingRemote) void this.resumeRemote(existing);
      this.renderSshTree();
      return;
    }

    const key = JSON.stringify([hostId, entry.path]);
    if (this.opening.has(key)) return;
    this.opening.add(key);
    const res = await nativeBridge.sshReadFile(hostId, entry.path).finally(() => this.opening.delete(key));
    if (hostId !== this.activeSshHostId || this.history?.isOpen) return;
    if (!res.ok || typeof res.content !== 'string') {
      this.monitor.verify(hostId);
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'Read failed' }));
      return;
    }

    this.syncActiveTabContentFromEditor();
    const remoteRef = {
      hostId,
      hostAlias,
      remotePath: res.remotePath || entry.path,
      revision: res.revision,
      mtime: res.mtime ?? 0,
    };

    this.openFileTab({ title: res.title || entry.name, filePath: null, content: readBlankParagraphs(res.content), remote: remoteRef });

    this.loadActiveTabIntoEditor();
    this.renderChrome();
    this.renderSshTree();
    this.scheduleSaveSession();
  }

  private async saveRemoteTab(tab: NoteTab): Promise<boolean> {
    const remote = tab.remote;
    if (!remote) return false;
    const { hostId, remotePath: path } = remote;
    const submitted = tab.content;
    const same = () => tab.remote === remote && this.tabs.includes(tab) && tab.content === submitted;
    let expected = remote.revision;
    if (!expected) {
      // A legacy session has no byte-level baseline. Establish one only if
      // the disk text still matches the original loaded in that session.
      const baseline = await nativeBridge.sshReadFile(hostId, path);
      if (!same()) return false;
      if (!baseline.ok || !baseline.revision || typeof baseline.content !== 'string') {
        this.monitor.verify(hostId);
        this.showToast(baseline.error || this.t('backup.changed'));
        return false;
      }
      if (readBlankParagraphs(baseline.content) === tab.savedContent) expected = baseline.revision;
    }
    let force = false;
    while (same()) {
      const result = await nativeBridge.sshWriteFile({
        hostId, path, content: submitted, expectedRevision: expected ?? 'unknown', force,
      });
      if (result.saved) {
        remote.mtime = result.mtime ?? remote.mtime;
        remote.revision = result.revision;
        tab.savedContent = submitted;
        tab.restorePending = false;
        this.clearExternal(tab);
        this.renderChrome();
        this.showToast(this.t('ssh.savedRemote', {name: tab.title}));
        return true;
      }
      if (!result.conflict || !result.revision) {
        this.monitor.verify(hostId);
        this.showToast(this.t('ssh.connectFail', {err: result.error || 'Write failed'}));
        return false;
      }
      const revision = result.revision;
      this.external.set(tab, { revision, mtime: result.remoteMtime });
      this.renderTabs();
      if (!same() || this.prompting || this.history?.isOpen) return false;
      this.dismissed.set(tab, revision);
      this.prompting = true;
      try {
        const backup = this.backups.allowed(tab);
        const settings = this.backups.settings;
        const choice = await askExternalChange({
          title: tab.title, host: remote.hostAlias, mtime: result.remoteMtime, dirty: this.isDirty(tab),
          onSave: true, backup, language: this.language,
        });
        if (!same() || choice === 'keep') return false;
        if (settings !== this.backups.settings) throw Error(this.t('backup.changed'));
        if (choice === 'reload') {
          this.selectTab(tab.id);
          await this.reloadRemoteTab(tab, revision);
          return false;
        }
        if (backup) {
          const original = await nativeBridge.sshReadFile(hostId, path);
          if (!original.ok || !original.revision || typeof original.content !== 'string') {
            this.monitor.verify(hostId);
            this.showToast(original.error || this.t('backup.changed'));
            return false;
          }
          if (original.revision !== revision) {
            // Never let a second change bypass the pre-overwrite snapshot.
            expected = 'changed-again';
            continue;
          }
          await this.backups.create(tab, 'beforeOverwrite', original.content);
        }
        // Force is scoped to the confirmed bytes. Another update must prompt again.
        expected = revision;
        force = true;
      } catch (error) {
        this.showToast(String(error));
        return false;
      } finally { this.prompting = false; }
    }
    return false;
  }

  private async createNewRemoteMarkdown(): Promise<void> {
    if (!this.activeSshHostId) return;
    const raw = window.prompt(this.t('ssh.newFilePrompt'), 'untitled.md');
    if (!raw || !raw.trim()) return;
    const res = await nativeBridge.sshCreateFile(this.activeSshHostId, this.activeSshDir, raw.trim());
    if (!res.ok || !res.remotePath) {
      this.monitor.verify(this.activeSshHostId);
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'Create failed' }));
      return;
    }
    await this.loadSshDirectory(this.activeSshDir);
    await this.openRemoteMarkdownFile({
      name: res.title || raw.trim(),
      path: res.remotePath,
      isDir: false,
      mtime: res.mtime ?? 0,
    });
  }

  private openSshAddModal(): void {
    this.sshModalMode = 'add';
    this.elSshModalTitle.textContent = this.t('ssh.modalAddTitle');
    this.elSshAddForm.classList.remove('hidden');
    this.elSshPwForm.classList.add('hidden');
    this.elSshAddForm.reset();
    this.elSshInPort.value = '22';
    this.elSshInDir.value = '~';
    this.elSshModalOverlay.classList.remove('hidden');
    this.elSshInAlias.focus();
  }

  private openSshPasswordModal(hostId: string): void {
    const host = this.sshHosts.find((h) => h.id === hostId);
    this.sshModalMode = 'password';
    this.pendingPwHostId = hostId;
    this.elSshModalTitle.textContent = this.t('ssh.modalPwTitle');
    this.elSshPwDesc.textContent = host
      ? `${host.alias} (${host.user ? `${host.user}@` : ''}${host.hostName})`
      : hostId;
    this.elSshPwInput.value = '';
    this.elSshPwSave.checked = true;
    this.elSshAddForm.classList.add('hidden');
    this.elSshPwForm.classList.remove('hidden');
    this.elSshModalOverlay.classList.remove('hidden');
    this.elSshPwInput.focus();
  }

  private closeSshModal(): void {
    this.sshModalMode = 'none';
    this.pendingPwHostId = null;
    this.elSshModalOverlay.classList.add('hidden');
    this.elSshPwInput.value = '';
    this.elSshInPw.value = '';
  }

  private async submitSshAddForm(): Promise<void> {
    const alias = this.elSshInAlias.value.trim();
    const hostName = this.elSshInHost.value.trim();
    const user = this.elSshInUser.value.trim();
    const port = Number(this.elSshInPort.value) || 22;
    const proxyJump = this.elSshInJump.value.trim();
    const defaultPath = this.elSshInDir.value.trim() || '~';
    const identityFile = this.elSshInKey.value.trim();
    const password = this.elSshInPw.value;

    if (!alias || !hostName) return;

    const res = await nativeBridge.sshSaveHost({
      alias,
      hostName,
      user,
      port,
      proxyJump,
      defaultPath,
      identityFile,
      password: password || undefined,
    });
    this.closeSshModal();
    if (res.ok && res.hostId) {
      if (res.hosts) this.sshHosts = res.hosts;
      this.renderSshHostBar();
      await this.connectToSshHost(res.hostId, password || undefined, Boolean(password));
    }
  }

  private async submitSshPwForm(): Promise<void> {
    const hostId = this.pendingPwHostId;
    const pw = this.elSshPwInput.value;
    const save = this.elSshPwSave.checked;
    this.closeSshModal();
    if (hostId && pw) {
      await this.connectToSshHost(hostId, pw, save);
    }
  }

  private updateLiveWatchUI(): void {
    const tab = this.getActiveTab();
    this.elBtnLiveWatch.classList.toggle('hidden', !tab?.remote);
    if (!tab?.remote) return;
    const online = this.monitor.phase(tab.remote.hostId) === 'online';
    const enabled = online && this.monitor.watches(tab);
    this.elBtnLiveWatch.classList.toggle('active', enabled);
    this.elBtnLiveWatch.setAttribute('aria-pressed', String(enabled));
    this.elLiveWatchLabel.textContent = online ? this.t(enabled ? 'ssh.liveWatchOn' : 'ssh.liveWatch')
      : this.connectionLabel(tab.remote.hostId);
  }

  private toggleLiveWatch(): void {
    const tab = this.getActiveTab();
    if (!tab?.remote) return;
    const phase = this.monitor.phase(tab.remote.hostId);
    if (phase === 'online') this.monitor.toggle(tab);
    else if (phase !== 'connecting') void this.connectToSshHost(tab.remote.hostId);
    this.updateLiveWatchUI();
  }

  private connectionLabel(id: string): string {
    const en = this.language === 'en';
    switch (this.monitor.phase(id)) {
      case 'online': return this.t('ssh.connected');
      case 'connecting': return en ? 'Connecting…' : '连接中…';
      case 'offline': return en ? 'Connection lost' : '连接已断开';
      default: return en ? 'Reconnect' : '点击重连';
    }
  }

  private async migrateVersions(id: string): Promise<void> {
    if (!this.backups.settings.remote) return;
    try {
      const count = await this.backups.migrate(id);
      if (count) this.showToast(this.language === 'en' ? `Migrated ${count} versions` : `已迁移并核验 ${count} 个版本`);
    } catch (error) {
      this.monitor.verify(id);
      this.showToast(`${this.t('backup.failed')} · ${error}`);
    }
  }

  private connectionChanged(id: string, phase: ReturnType<RemoteMonitor['phase']>, restored: boolean): void {
    const host = this.sshHosts.find(h => h.id === id);
    if (host) host.connected = phase === 'online';
    this.renderSshHostBar();
    if (this.sshPopoverOpen) this.renderSshHostPopover();
    this.renderTabs();
    if (this.tabs.length) this.updateStatusBar();
    if (phase === 'offline') {
      this.showToast(this.t('ssh.disconnected', { host: host?.alias || id }));
    }
    if (phase !== 'online') return;
    if (restored) {
      this.showToast(this.t('ssh.connectOk', { host: host?.alias || id }));
      if (this.activeSshHostId === id) void this.loadSshDirectory(this.activeSshDir);
    }
    void this.migrateVersions(id);
    void this.resumeHostTabs(id);
  }

  private async resumeHostTabs(id: string): Promise<void> {
    // Load the visible note first. Limit concurrency on the shared SSH socket.
    const current = this.getActiveTab();
    const tabs = this.tabs.filter(t => t.remote?.hostId === id).sort((a, b) => Number(b === current) - Number(a === current));
    for (const tab of tabs) {
      if (this.monitor.phase(id) !== 'online') return;
      if (!this.tabs.includes(tab) || !tab.remote) continue;
      if (tab.awaitingRemote || !tab.remote.revision) await this.resumeRemote(tab);
      else await this.backups.retry(tab).catch(() => {});
    }
  }

  // After a restart the Mac holds a path only. Never allow an empty placeholder
  // to be saved over the server file. Older sessions may still have unsaved edits.
  private async resumeRemote(tab: NoteTab): Promise<void> {
    const remote = tab.remote;
    if (!remote || this.loadingRemote.has(tab)) return;
    this.loadingRemote.add(tab);
    try {
      const res = await nativeBridge.sshReadFile(remote.hostId, remote.remotePath);
      if (!this.tabs.includes(tab) || tab.remote !== remote || this.monitor.phase(remote.hostId) !== 'online') return;
      if (!res.ok || typeof res.content !== 'string' || !res.revision) {
        this.monitor.verify(remote.hostId);
        this.showToast(res.error || this.t('backup.changed'));
        return;
      }
      const content = readBlankParagraphs(res.content);
      if (!tab.awaitingRemote && tab.savedContent !== content) {
        this.detectExternal(tab, res);
        return;
      }
      if (tab.awaitingRemote) {
        tab.content = tab.savedContent = content;
        tab.awaitingRemote = false;
      }
      remote.revision = res.revision;
      remote.mtime = res.mtime ?? 0;
      if (tab === this.getActiveTab()) this.loadActiveTabIntoEditor();
      this.renderChrome();
      this.scheduleSaveSession();
    } finally { this.loadingRemote.delete(tab); }
  }

  private clearExternal(tab: NoteTab): void {
    this.external.delete(tab);
    this.dismissed.delete(tab);
  }

  private detectExternal(tab: NoteTab, status: RemoteStatus): void {
    if (!tab.remote || this.saving.has(tab) || tab.awaitingRemote || (this.loadingRemote.has(tab) && tab.remote.revision)) return;
    const previous = this.external.get(tab);
    if (status.revision && status.revision === tab.remote.revision) {
      if (previous) {
        this.clearExternal(tab);
        this.renderTabs();
      }
      return;
    }
    if (!status.revision && !status.error) return;
    if (!previous || previous.revision !== status.revision || previous.error !== status.error) {
      this.external.set(tab, status);
      this.dismissed.delete(tab);
      this.renderTabs();
      if (status.error && tab === this.getActiveTab()) this.showToast(status.error);
    }
    void this.promptExternal(tab);
  }

  private async promptExternal(tab: NoteTab, again = false): Promise<void> {
    const change = this.external.get(tab);
    if (!change || !tab.remote || this.getActiveTab() !== tab || this.prompting || this.history?.isOpen ||
        this.settingsOpen || this.sshModalMode !== 'none' || this.restoring || this.saving.has(tab) ||
        this.monitor.phase(tab.remote.hostId) !== 'online') return;
    if (!change.revision) {
      if (again && change.error) this.showToast(change.error);
      return;
    }
    if (!again && this.dismissed.get(tab) === change.revision) return;
    this.dismissed.set(tab, change.revision);
    this.prompting = true;
    const text = tab.content;
    const settings = this.backups.settings;
    try {
      const answer = await askExternalChange({
        title: tab.title, host: tab.remote.hostAlias, mtime: change.mtime, dirty: this.isDirty(tab),
        onSave: false, backup: this.backups.allowed(tab), language: this.language,
      });
      if (answer === 'reload' && tab === this.getActiveTab() && text === tab.content) {
        if (settings !== this.backups.settings) throw Error(this.t('backup.changed'));
        await this.reloadRemoteTab(tab, change.revision);
      }
    } catch (error) {
      this.showToast(String(error));
    } finally { this.prompting = false; }
  }

  private async reloadRemoteTab(tab: NoteTab, expected: string): Promise<void> {
    const remote = tab.remote;
    if (!remote || this.restoring || this.history?.isOpen) return;
    const previous = tab.content;
    const settings = this.backups.settings;
    const same = () => this.backups.settings === settings && tab === this.getActiveTab() && tab.remote === remote && tab.content === previous;
    const res = await nativeBridge.sshReadFile(remote.hostId, remote.remotePath);
    if (!same()) return;
    if (!res.ok || typeof res.content !== 'string' || !res.revision) {
      this.monitor.verify(remote.hostId);
      this.showToast(res.error || this.t('backup.changed'));
      return;
    }
    if (res.revision !== expected) {
      this.external.set(tab, res);
      this.dismissed.delete(tab);
      this.showToast(this.t('backup.changed'));
      return;
    }
    if (previous !== res.content && this.backups.allowed(tab) && (this.isDirty(tab) || this.backups.settings.auto)) {
      if (this.isDirty(tab) && snapshotText(previous) !== previous) throw Error(this.t('backup.remoteInline'));
      await this.backups.create(tab, 'beforeReload', previous);
    }
    if (!same() || this.external.get(tab)?.revision !== expected) return;
    const scroll = this.elEditorScroll.scrollTop;
    const pos = this.viewMode === 'source' ? this.elSourceEditor.selectionStart : this.mdEditor.editor.state.selection.from;
    this.backups.status(tab).firstEdit = true;
    this.backups.status(tab).changed = false;
    this.backups.stop(tab);
    tab.content = tab.savedContent = readBlankParagraphs(res.content);
    remote.mtime = res.mtime ?? remote.mtime;
    remote.revision = res.revision;
    tab.restorePending = false;
    this.clearExternal(tab);
    this.sourceHistories.delete(tab);
    this.loadActiveTabIntoEditor();
    if (this.viewMode === 'source') this.elSourceEditor.setSelectionRange(pos, pos);
    else this.mdEditor.editor.commands.setTextSelection(Math.min(pos, this.mdEditor.editor.state.doc.content.size - 1));
    this.elEditorScroll.scrollTop = scroll;
    tab.scrollTop = scroll;
    this.renderChrome();
    this.scheduleSaveSession();
    this.showToast(this.t('ssh.remoteSynced'));
  }

  // ==================== Auto-Update (GitHub Releases) ====================

  private scheduleSilentUpdateCheck(): void {
    if (!isNativeApp()) return;
    const key = 'sevenNote.lastAutoUpdateCheck';
    const last = Number(localStorage.getItem(key) || '0');
    const twelveHours = 12 * 60 * 60 * 1000;
    if (Date.now() - last < twelveHours) return;
    window.setTimeout(() => {
      localStorage.setItem(key, String(Date.now()));
      void this.checkForUpdates(false);
    }, 4500);
  }

  private async checkForUpdates(manual: boolean): Promise<void> {
    if (manual) {
      this.elBtnCheckUpdates.disabled = true;
      this.elBtnCheckUpdates.textContent = this.t('about.checking');
    }
    const res = await nativeBridge.checkUpdates(!manual);
    if (manual) {
      this.elBtnCheckUpdates.disabled = false;
      this.elBtnCheckUpdates.textContent = this.t('about.checkUpdate');
    }

    if (!res.ok) {
      if (manual) {
        this.showToast(this.t('update.checkFailed', { err: res.error || 'Network error' }));
      }
      return;
    }

    if (res.hasUpdate && res.latestVersion) {
      this.openUpdateModal(res);
    } else if (manual) {
      this.showToast(this.t('update.upToDate', { v: res.currentVersion || appVersion }));
    }
  }

  private openUpdateModal(info: UpdateCheckResult): void {
    this.pendingUpdate = info;
    this.updateModalOpen = true;
    this.updateDownloading = false;
    this.closeSettings();
    this.elUpdateCurVer.textContent = `v${info.currentVersion || appVersion}`;
    this.elUpdateNewVer.textContent = `v${info.latestVersion || ''}`;
    this.elUpdateNotes.textContent = (info.notes || '').trim() || this.t('update.noNotes');
    this.elUpdateProgressWrap.classList.add('hidden');
    this.elUpdateProgressBar.style.width = '0%';
    this.elBtnUpdateInstall.disabled = false;
    this.elBtnUpdateInstall.textContent = info.canAutoInstall ? this.t('update.install') : this.t('update.openPage');
    this.elUpdateModalOverlay.classList.remove('hidden');
  }

  private closeUpdateModal(): void {
    if (!this.updateModalOpen) return;
    if (this.updateDownloading) {
      void nativeBridge.cancelUpdate();
      this.updateDownloading = false;
    }
    this.updateModalOpen = false;
    this.elUpdateModalOverlay.classList.add('hidden');
  }

  private handleUpdateProgress(ratio: number): void {
    const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
    this.elUpdateProgressBar.style.width = `${pct}%`;
    this.elUpdateProgressText.textContent =
      pct >= 100 ? this.t('update.installing') : this.t('update.downloading', { pct });
  }

  private async startInstallUpdate(): Promise<void> {
    const info = this.pendingUpdate;
    if (!info?.downloadUrl || this.updateDownloading) return;

    this.updateDownloading = true;
    this.elBtnUpdateInstall.disabled = true;
    this.elUpdateProgressWrap.classList.remove('hidden');
    this.elUpdateProgressBar.style.width = '4%';
    this.elUpdateProgressText.textContent = this.t('update.downloading', { pct: 0 });

    const res = await nativeBridge.installUpdate({
      downloadUrl: info.downloadUrl,
      sha256: info.sha256,
      htmlUrl: info.htmlUrl,
    });

    this.updateDownloading = false;
    if (res.restarting) {
      this.elUpdateProgressBar.style.width = '100%';
      this.elUpdateProgressText.textContent = this.t('update.installing');
    } else if (res.openedBrowser) {
      this.closeUpdateModal();
    } else {
      this.elBtnUpdateInstall.disabled = false;
      this.elUpdateProgressWrap.classList.add('hidden');
      this.showToast(this.t('update.installFailed', { err: res.error || 'Unknown error' }));
    }
  }

  private bindNativeCommands(): void {
    window.__sevenNoteCommand = (cmd: NativeCommand) => {
      if (this.prompting && !['prepareClose', 'flushSession', 'syncPreferences'].includes(cmd.type)) return;
      if (this.history?.isOpen) {
        if (cmd.type === 'undo' || cmd.type === 'redo') {
          if (document.activeElement?.matches('#version-prompt input, #version-prompt textarea')) document.execCommand(cmd.type);
          return;
        }
        if (cmd.type === 'openFiles') this.history.close();
        if (this.history?.isOpen && !['flushSession', 'prepareClose', 'syncPreferences'].includes(cmd.type)) return;
      }
      switch (cmd.type) {
        case 'prepareClose':
          if (typeof cmd.payload === 'string') void this.prepareClose(cmd.payload);
          break;
        case 'showVersionHistory':
        case 'quickBackup':
          this.openHistory(cmd.type === 'quickBackup');
          break;
        case 'newTab':
          this.newTab();
          break;
        case 'closeTab':
          void this.closeTab();
          break;
        case 'save':
          void this.saveActiveTab(false);
          break;
        case 'saveAs':
          void this.saveActiveTab(true);
          break;
        case 'exportPdf':
          void this.exportActiveTabPdf();
          break;
        case 'exportDocx':
          void this.exportActiveTabDocx();
          break;
        case 'openFile':
          void this.openFileDialog();
          break;
        case 'openFiles':
          if (Array.isArray(cmd.payload)) {
            this.openExternalFiles(cmd.payload as Array<{ filePath: string; title: string; content: string }>);
          }
          break;
        case 'openSettings':
          this.openSettings('appearance');
          break;
        case 'checkUpdates':
          void this.checkForUpdates(true);
          break;
        case 'updateProgress':
          if (typeof cmd.payload === 'number') {
            this.handleUpdateProgress(cmd.payload);
          }
          break;
        case 'toggleSidebar':
          this.toggleSidebar();
          break;
        case 'toggleFormatBar':
          this.toggleFormatBar();
          break;
        case 'toggleImmersive':
          this.toggleImmersiveMode();
          break;
        case 'toggleMode':
          this.toggleViewMode();
          break;
        case 'toggleTheme':
          this.toggleTheme();
          break;
        case 'setTheme':
          if (typeof cmd.payload === 'string') {
            this.setTheme(cmd.payload);
          }
          break;
        case 'syncPreferences':
          if (cmd.payload && typeof cmd.payload === 'object') {
            const p = cmd.payload as Partial<PersistedSession>;
            if (p.ssh) {
              this.monitor.configure(p.ssh);
              this.showSSHSettings();
              this.updateLiveWatchUI();
            }
            if (p.backup) {
              this.backups.configure(p.backup, this.tabs);
              this.showBackupSettings();
            }
            if (p.theme) this.applyTheme(resolveTheme(p.theme).id);
            if (p.fontSize) this.fontSize = p.fontSize;
            if (p.editorWidth) this.editorWidth = p.editorWidth;
            if (typeof p.autoSaveFiles === 'boolean') this.autoSaveFiles = p.autoSaveFiles;
            if (typeof p.docxFirstLineIndent === 'boolean') this.docxFirstLineIndent = p.docxFirstLineIndent;
            if (typeof p.docxStripColors === 'boolean') this.docxStripColors = p.docxStripColors;
            if (p.language === 'zh' || p.language === 'en') {
              this.language = p.language;
              this.applyLanguage();
            }
            this.applyTypographySettings();
          }
          break;
        case 'toggleFind':
          this.toggleFind(true);
          break;
        case 'insertTable':
          if (this.viewMode !== 'render') this.setViewMode('render');
          this.mdEditor.insertTable();
          break;
        case 'toggleTaskList':
          if (this.viewMode !== 'render') this.setViewMode('render');
          this.mdEditor.toggleTaskList();
          break;
        case 'undo':
        case 'redo':
          this.applyHistory(cmd.type);
          break;
        case 'flushSession':
          void this.persistSessionNow();
          break;
        case 'selectTabIndex':
          if (typeof cmd.payload === 'number' && cmd.payload >= 0 && cmd.payload < this.tabs.length) {
            this.selectTab(this.tabs[cmd.payload].id);
          }
          break;
      }
    };
  }
}

new SevenNoteApp();
