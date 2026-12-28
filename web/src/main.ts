import 'katex/dist/katex.min.css';
import './style.css';
import { version as appVersion } from '../package.json';
import { isNativeApp, nativeBridge, type RemoteStatus, type SaveRequest } from './bridge';
import { changedDocument, CloseBatch, isDirty, type CloseChoice } from './closeBatch';
import { activeImports, adoptImports, imageReferences, isWebImage, portableText, saveImages, verifyImagePaths, type OrganizeOptions } from './imageReferences';
import { chooseImageOrganization } from './imageOrganizer';
import { findText, MarkdownEditor } from './editor';
import { commitMathPopover, mathPopoverOpen } from './math';
import { applyDomTranslations, translate } from './i18n';
import { SourceHistory } from './sourceHistory';
import type { VersionHistory } from './versionHistory';
import { documentKey, snapshotText, VersionBackups } from './versions';
import { askExternalChange, renderSSHSettings } from './sshSettings';
import { RemoteMonitor } from './remoteMonitor';
import { renderBackupSettings } from './backupSettings';
import { documentTokens, readBlankParagraphs } from './blankParagraphs';
import { resolveTheme, THEMES } from './themes';
import type {
  AppLanguage,
  AppSettingsInfo,
  CopiedFormat,
  EditorFontSize,
  EditorViewMode,
  EditorWidth,
  NativeCommand,
  LocalFile,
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

type Organization = ReturnType<typeof saveImages> & { options: OrganizeOptions };
type SavePoint = Pick<NoteTab, 'content' | 'editNumber'>;

class SevenNoteApp {
  private tabs: NoteTab[] = [];
  private activeTabId = '';
  private sidebarOpen = true;
  private formatBarOpen = true;
  private immersiveMode = false;
  private outlineCollapsed = false;
  private filesCollapsed = false;
  private collapsedOutlineKeys = new Set<string>();
  private theme: ThemeId = 'editorial-light';
  private themePopoverOpen = false;
  private exportPopoverOpen = false;
  private fontSize: EditorFontSize = 'standard';
  private editorWidth: EditorWidth = 'standard';
  private autoSaveFiles = false;
  private autoReload = false;
  private watchLocalFiles = true;
  private watched = '';
  private readonly localChecks = new WeakMap<NoteTab, number>();
  private readonly reloading = new WeakMap<NoteTab, {task: Promise<void>; fileIdentity?: string}>();
  private organizing = false;
  private closeToken?: string;
  private closingTabs?: NoteTab[];
  private readonly deferredLocal = new Set<string>();
  private readonly deferredOpens: LocalFile[] = [];
  private closeBatch?: CloseBatch;
  private frozen = false;
  private docxFirstLineIndent = false;
  private docxStripColors = false;
  private language: AppLanguage = 'zh';
  private activeSettingsTab = 'appearance';
  private nativeSettings: AppSettingsInfo | null = null;
  private viewMode: EditorViewMode = 'render';
  private formatPainterMode: 'off' | 'single' | 'locked' = 'off';
  private copiedFormat: CopiedFormat | null = null;
  private findOpen = false;
  private search = findText('', '');
  private activeOutlineId = '';

  // Remote SSH state
  private sidebarSource: 'local' | 'remote' = 'local';
  private sshHosts: SSHHostInfo[] = [];
  private activeSshHostId: string | null = null;
  private activeSshDir = '~';
  private directoryIdentity?: string;
  private sshEntries: SSHDirEntry[] = [];
  private sshPopoverOpen = false;
  private pendingPwHostId: string | null = null;
  private directoryRequest = 0;
  private hostsRequest = 0;
  private readonly connecting = new Map<string, object>();
  private readonly external = new WeakMap<NoteTab, RemoteStatus & {fileIdentity?: string}>();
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
  private updateRequest = 0;
  private pendingUpdate: UpdateCheckResult | null = null;
  private updateDownloading = false;

  private mdEditor: MarkdownEditor;
  private history?: VersionHistory;
  private readonly backups = new VersionBackups((tab, error) => {
    if (error && tab.remote) this.monitor.verify(tab.remote.hostId);
    if (error) this.showToast(`${this.t('backup.failed')} · ${tab.title} · ${error}`);
    if (tab === this.getActiveTab()) this.updateBackupStatus(tab);
  });
  private readonly saving = new Map<NoteTab, { task: Promise<boolean>; queue?: () => void }>();
  private readonly discarded = new WeakSet<NoteTab>();
  private readonly fileTimers = new WeakMap<NoteTab, number>();
  private restoring = false;
  private readonly sourceHistories = new WeakMap<NoteTab, SourceHistory>();
  private readonly fieldHistories = new WeakMap<HTMLInputElement, SourceHistory>();
  private saveSessionTimer?: number;
  private retrySessionTimer?: number;
  private sessionRequest = 0;
  private sessionFailed = false;
  private readonly savedDrafts = new Map<string, string>();
  private uiRefreshTimer: number | null = null;
  private toastTimer: number | null = null;
  private sourceHintVisible = false;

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
  private elSettingsOverlay = document.getElementById('settings-overlay') as HTMLDialogElement;
  private elSettingsThemeGrid = document.getElementById('settings-theme-grid')!;
  private elSettingsPanelTitle = document.getElementById('settings-panel-title')!;
  private elSettingNotesDir = document.getElementById('setting-notes-dir')!;
  private elSettingPdfDir = document.getElementById('setting-pdf-dir')!;
  private elSettingDocxDir = document.getElementById('setting-docx-dir')!;
  private elSettingDefaultDesc = document.getElementById('setting-default-app-desc')!;
  private elSettingDefaultBadge = document.getElementById('setting-default-badge')!;
  private elBtnSetDefaultApp = document.getElementById('btn-set-default-app') as HTMLButtonElement;
  private elToggleFormatBar = document.getElementById('toggle-format-bar') as HTMLInputElement;
  private elOrganize = document.getElementById('ctx-organize') as HTMLButtonElement;
  private elToggleAutoSave = document.getElementById('toggle-autosave') as HTMLInputElement;
  private elAutoReload = document.getElementById('toggle-auto-reload') as HTMLInputElement;
  private elWatchLocal = document.getElementById('toggle-watch-local') as HTMLInputElement;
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
  private elSshModalOverlay = document.getElementById('ssh-modal-overlay') as HTMLDialogElement;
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
  private elUpdateCheckStatus = document.getElementById('update-check-status')!;
  private elUpdateModalOverlay = document.getElementById('update-modal-overlay') as HTMLDialogElement;
  private readonly overlays = [this.elUpdateModalOverlay, this.elSshModalOverlay, this.elSettingsOverlay];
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
      useNativeTextSelection: () => isNativeApp() && this.formatPainterMode === 'off',
      pasteSource: (source, caret) => {
        this.setViewMode('source');
        if (this.viewMode !== 'source') return;
        const tab = this.getActiveTab();
        const input = this.elSourceEditor;
        const history = this.sourceHistories.get(tab)!;
        history.rememberSelection(input, true);
        input.value = source;
        const pos = source.slice(0, caret).replace(/\r\n/g, '\n').length;
        input.setSelectionRange(pos, pos);
        history.record(input, 'insertFromPaste', source);
        this.autoResizeSourceEditor();
        this.handleContentChanged(tab, source);
        this.showToast(this.t('edit.pastedSource'));
      },
      unsafeEdit: () => this.offerSource('edit.protected'),
      onUpdate: () => {
        this.handleContentChanged();
        this.updateFormatBarState();
      },
      onSelectionUpdate: () => {
        this.updateTableBar();
        this.updateFormatBarState();
      },
      activeTab: () => this.viewMode === 'render' ? this.getActiveTab() : undefined,
      imported: (tab, markdown) => {
        if (!this.tabs.includes(tab)) return;
        this.handleContentChanged(tab, markdown);
        if (tab === this.getActiveTab()) this.loadActiveTabIntoEditor();
      },
      importsFinished: tab => { if (this.tabs.includes(tab)) void this.promptExternal(tab); },
      importFailed: reason => this.showToast(this.t(`images.${reason ?? 'interrupted'}`)),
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
    // A first explicit edit can store just one field, including remote=false.
    this.backups.configure(session?.backup ?? {}, []);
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
      this.autoReload = session.autoReload === true;
      this.watchLocalFiles = session.watchLocalFiles !== false;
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

        let { revision, fileIdentity } = savedTab;
        let historyIdentity: string | undefined;
        // A crash snapshot may contain edits. Bind its old baseline only when
        // the last confirmed text still matches the bytes we have just read.
        if (savedTab.filePath && !savedTab.remote) {
          const disk = await nativeBridge.readFile(savedTab.filePath);
          if (disk) {
            const actual = readBlankParagraphs(disk.content);
            if (savedTab.reopenFromDisk || (!savedTab.restorePending && savedTab.content === savedTab.savedContent)) {
              if (!savedTab.reopenFromDisk && actual !== content) {
                try { await this.backups.replacing({ ...savedTab, content, scrollTop: 0 }); }
                catch { /* A failed backup must not turn the cached copy into a new disk baseline. */ }
              }
              content = savedContent = actual;
              revision = disk.revision;
              fileIdentity = disk.fileIdentity;
              historyIdentity = disk.historyIdentity;
            } else if (!revision && actual === savedContent) {
              revision = disk.revision;
              fileIdentity = disk.fileIdentity;
              historyIdentity = disk.historyIdentity;
            } else if (fileIdentity === disk.fileIdentity) {
              historyIdentity = disk.historyIdentity;
            }
          }
        }

        const cleanTitle =
          savedTab.isDraft && /^未命名草稿\s+\d+$/.test(savedTab.title) ? this.t('sidebar.untitledDraft') : savedTab.title;

        if (savedTab.isDraft) this.savedDrafts.set(savedTab.id, content);
        this.tabs.push({
          id: savedTab.id, revision, fileIdentity, historyIdentity,
          imports: savedTab.imports, imageSourceDirectory: savedTab.imageSourceDirectory, imageOrigins: savedTab.imageOrigins,
          title: cleanTitle,
          filePath: savedTab.filePath,
          content,
          savedContent,
          isDraft: savedTab.isDraft,
          restorePending: !awaitingRemote && savedTab.restorePending,
          awaitingRemote,
          scrollTop: savedTab.scrollTop ?? 0,
          remote: savedTab.remote ? { ...savedTab.remote, connectionId: undefined } : null,
        });
      }

      const validActive = this.tabs.some((t) => t.id === session.activeTabId)
        ? session.activeTabId!
        : this.tabs[0].id;
      this.activeTabId = validActive;
    } else {
      const welcomeTab = this.createDraftTab(WELCOME_MD);
      welcomeTab.savedContent = WELCOME_MD;
      this.tabs = [welcomeTab];
      this.activeTabId = welcomeTab.id;
    }

    for (const tab of this.tabs) {
      this.backups.bindLocal(tab);
      if (isDirty(tab)) this.backups.edited(tab);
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
    window.__sevenNoteCheckImages = (text, paths) => {
      if (!verifyImagePaths(text, paths)) return false;
      // A missing source range must not pass verification just because both scans missed it.
      const doc = this.mdEditor.editor.markdown?.parse(text);
      if (!doc) return false;
      let index = 0;
      const matches = (node: typeof doc): boolean => node.type === 'image'
        ? node.attrs?.src === paths[index++]
        : (node.content ?? []).every(matches);
      return matches(doc) && index === paths.length;
    };
    window.__sevenNoteClose = (phase, token, choice) => this.windowClose(phase, token, choice);
    window.addEventListener('focus', () => this.registerFiles(true));
    this.checkLocalFiles();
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

  private createDraftTab(initialContent = '', customTitle?: string): NoteTab {
    return {
      id: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      title: customTitle ?? this.t('sidebar.untitledDraft'),
      filePath: null,
      content: initialContent,
      savedContent: '',
      isDraft: true,
      scrollTop: 0,
    };
  }

  private syncActiveTabContentFromEditor(commitFormula = true): boolean {
    const tab = this.getActiveTab();
    if (!tab) return true;
    if (this.viewMode === 'render') {
      if (commitFormula && !commitMathPopover()) return false;
      // onUpdate already recorded user edits. Don't round-trip untouched snapshots
      // through the Markdown serializer on preview, tab changes or session saves.
      this.mdEditor.rememberTab(tab);
    } else {
      // Source input events already updated the model. Preserve raw line endings.
      this.sourceHistories.get(tab)?.rememberSelection(this.elSourceEditor);
    }
    if (!tab.awaitingRemote) tab.scrollTop = this.elEditorScroll.scrollTop;
    return true;
  }

  private dirOf(filePath: string | null): string | null {
    if (!filePath) return null;
    const idx = filePath.lastIndexOf('/');
    return idx >= 0 ? filePath.slice(0, idx) || '/' : null;
  }

  private loadActiveTabIntoEditor(): void {
    if (this.sourceHintVisible) this.elToast.classList.add('hidden');
    // The mounted view can reuse the same image handle for different tabs.
    this.mdEditor.cancelImageResize?.();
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
    this.mdEditor.setRemoteHost(tab.remote ? tab.remote.connectionId ?? 'offline' : null);
    this.mdEditor.setBaseDir(this.dirOf(tab.remote ? tab.remote.remotePath : tab.filePath));

    if (this.viewMode === 'render') {
      this.elSourceEditor.classList.add('hidden');
      this.elEditorMount.classList.remove('hidden');
      if (this.mdEditor.loadTab(tab) === 'table') this.offerSource('edit.tableOverflow');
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
    } else if (tab.filePath) this.checkLocalFiles([tab.filePath]);
    void this.promptExternal(tab);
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

  private handleContentChanged(tab = this.getActiveTab(), imported?: string): void {
    if (!tab || tab.awaitingRemote) return;
    if (tab === this.getActiveTab() && this.findOpen && this.elFindInput.value) this.runSearch();
    const previous = tab.content;
    tab.content = imported ?? (this.viewMode === 'render' ? this.mdEditor.getMarkdown(tab) : this.elSourceEditor.value);
    if (tab.content !== previous) {
      adoptImports(tab);
      tab.editNumber = (tab.editNumber ?? 0) + 1;
      this.discarded.delete(tab);
      this.backups.edited(tab, previous);
      if (tab.isDraft && tab === this.getActiveTab()) this.updateDraftStatus(tab);
    }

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
      if (!this.tabs.includes(tab) || !this.autoSaveFiles || !tab.filePath || tab.restorePending || !isDirty(tab)) return;
      if (this.external.has(tab) || this.discarded.has(tab)) return;
      const closing = this.closeToken && (!this.closingTabs || this.closingTabs.includes(tab));
      if (closing || this.frozen || this.organizing || this.restoring || this.reloading.has(tab) ||
          this.saving.has(tab) || ((this.history?.isOpen || mathPopoverOpen()) && tab === this.getActiveTab())) {
        this.scheduleAutoSaveFile(tab);
        return;
      }
      void this.saveTab(tab, false, false);
    }, 1500));
  }

  private scheduleSaveSession(): void {
    // Continuous typing must not postpone crash recovery indefinitely.
    this.saveSessionTimer ??= window.setTimeout(() => void this.persistSessionNow(), 500);
  }

  private cancelSessionSave(): void {
    window.clearTimeout(this.saveSessionTimer);
    window.clearTimeout(this.retrySessionTimer);
    this.saveSessionTimer = this.retrySessionTimer = undefined;
    this.sessionRequest++;
  }

  private async persistSessionNow(): Promise<void> {
    if (this.frozen) {
      this.saveSessionTimer = undefined;
      if (!this.closeBatch) this.scheduleSaveSession();
      return;
    }
    await this.writeSession(this.sessionSnapshot());
  }

  private async writeSession(session: PersistedSession, detached?: NoteTab): Promise<boolean> {
    this.cancelSessionSave();
    const request = this.sessionRequest;
    const saved = await (detached ? nativeBridge.detachTab(detached, session) : nativeBridge.saveSession(session))
      .catch(() => false);
    if (request !== this.sessionRequest) return saved;
    if (saved) {
      this.savedDrafts.clear();
      for (const tab of session.tabs ?? []) if (tab.isDraft) this.savedDrafts.set(tab.id, tab.content);
      if (this.sessionFailed && this.elToastText.textContent === this.t('status.sessionFailed')) this.elToast.classList.add('hidden');
    } else if (!this.frozen) {
      if (!this.sessionFailed) this.showToast(this.t('status.sessionFailed'));
      this.retrySessionTimer = window.setTimeout(() => void this.persistSessionNow(), 5000);
    }
    this.sessionFailed = !saved;
    const tab = this.getActiveTab();
    if (tab?.isDraft) this.updateDraftStatus(tab);
    return saved;
  }

  private sessionSnapshot(tabs = this.tabs, activeTabId = this.activeTabId): PersistedSession {
    // A periodic session snapshot must not interrupt an unfinished formula.
    this.syncActiveTabContentFromEditor(false);
    return {
      autoReload: this.autoReload, watchLocalFiles: this.watchLocalFiles,
      backup: this.backups.settings,
      ssh: this.monitor.settings,
      activeTabId,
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
      tabs: tabs.map((t) => ({
        id: t.id,
        revision: t.revision,
        fileIdentity: t.fileIdentity,
        imports: t.remote ? undefined : activeImports(t),
        imageSourceDirectory: t.remote ? undefined : t.imageSourceDirectory,
        imageOrigins: t.remote ? undefined : t.imageOrigins,
        title: t.title,
        filePath: t.filePath,
        content: t.remote ? '' : t.content,
        savedContent: t.remote ? '' : t.savedContent,
        awaitingRemote: !!t.remote,
        scrollTop: t.scrollTop,
        isDraft: t.isDraft,
        restorePending: t.restorePending,
        remote: t.remote ? { ...t.remote, connectionId: undefined } : null,
      })),
    };
  }

  // ==================== Tab Operations ====================

  newTab(): void {
    if (this.closeToken) return;
    if (!this.syncActiveTabContentFromEditor()) return;
    const tab = this.createDraftTab();
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    this.activateTab();
    this.focusEditor();
  }

  selectTab(id: string): void {
    if (id === this.activeTabId) return;
    if (!this.syncActiveTabContentFromEditor()) return;
    this.activeTabId = id;
    this.activateTab();
  }

  private activateTab(): void {
    this.activeOutlineId = '';
    this.collapsedOutlineKeys.clear();
    this.loadActiveTabIntoEditor();
    this.renderChrome();
    if (this.sidebarSource === 'remote') this.renderSshTree();
    this.scheduleSaveSession();
  }

  async closeTab(id = this.activeTabId): Promise<void> {
    await this.closeTabs(this.tabs.filter(t => t.id === id));
  }

  private async closeOtherTabs(keepId: string): Promise<void> {
    if (this.tabs.some(t => t.id === keepId)) await this.closeTabs(this.tabs.filter(t => t.id !== keepId));
  }

  private async closeTabs(tabs: NoteTab[], detach = false): Promise<void> {
    if (!tabs.length || this.closeToken || this.prompting || this.organizing || this.restoring) return;
    const token = 'tabs-' + Date.now();
    this.closeToken = token;
    this.closingTabs = tabs;
    const settings = this.backups.beginClose(tabs);
    try {
      if (!this.syncActiveTabContentFromEditor()) return;
      const work = this.pendingWork(tabs);
      if (work.length && (await Promise.all(work)).includes(false)) return;
      if (tabs.some(t => !this.tabs.includes(t))) return;
      const batch = new CloseBatch(token, tabs, false, settings);
      const dirty = tabs.filter(isDirty).map(t => changedDocument(t, this.backups));
      if (!detach && (dirty.length || tabs.some(t => this.backups.status(t).changed || this.backups.status(t).error))) {
        const choice = dirty.length ? await nativeBridge.confirmCloseUnsaved(dirty, this.language) : 'save';
        if (choice === 'cancel') return;
        const result = await this.applyClose(batch, choice);
        if (result.warning) await nativeBridge.reportCloseWarning(result.warning, this.language);
        if (!result.ok) return;
      }
      const closeWindow = tabs.length === this.tabs.length && await nativeBridge.getWindowCount() > 1;
      if (!batch.valid(this.tabs) || this.pendingWork(tabs).length || mathPopoverOpen()) return;
      const current = this.getActiveTab();
      const idx = this.tabs.indexOf(current);
      const remaining = this.tabs.filter(t => !tabs.includes(t));
      if (!remaining.length) remaining.push(this.createDraftTab());
      const next = tabs.includes(current) ? remaining[Math.max(0, Math.min(idx - 1, remaining.length - 1))] : current;
      if (isNativeApp()) {
        // Commit the new list before removing recovery data from memory.
        // This also keeps a failed session write from resurrecting a discard.
        this.frozen = true;
        document.body.inert = true;
        try {
          const session = this.sessionSnapshot(remaining, next.id);
          const committed = await this.writeSession(session, detach ? tabs[0] : undefined);
          if (!committed || !batch.valid(this.tabs)) {
            this.showToast(this.t('close.sessionFailed'));
            this.scheduleSaveSession();
            return;
          }
        } finally {
          this.frozen = false;
          document.body.inert = false;
        }
      }
      for (const tab of tabs) {
        this.backups.stop(tab);
        window.clearTimeout(this.fileTimers.get(tab));
      }
      this.tabs = remaining;
      if (tabs.includes(current)) {
        this.activeTabId = next.id;
        this.loadActiveTabIntoEditor();
      }
      this.renderChrome();
      if (this.sidebarSource === 'remote') this.renderSshTree();
      if (!isNativeApp()) void this.persistSessionNow();
      if (closeWindow) nativeBridge.closeWindow();
    } finally {
      this.closeToken = undefined;
      this.closingTabs = undefined;
      this.resumeFileOpens();
      this.backups.resume(tabs.filter(t => this.tabs.includes(t)));
      if (this.deferredLocal.size) {
        this.checkLocalFiles([...this.deferredLocal]);
        this.deferredLocal.clear();
      }
      void this.promptExternal(this.getActiveTab());
    }
  }

  detachTabToNewWindow(id: string): void {
    const tab = this.tabs.find(t => t.id === id);
    if (!isNativeApp() || !tab || this.tabs.length <= 1 || this.reloading.has(tab) || this.pendingWork([tab]).length) return;
    void this.closeTabs([tab], true);
  }

  async saveActiveTab(forceSaveAs = false): Promise<boolean> {
    if (this.closeToken || this.organizing) return false;
    if (!this.syncActiveTabContentFromEditor()) return false;
    return this.saveTab(this.getActiveTab(), forceSaveAs);
  }

  private saveTab(tab: NoteTab, forceSaveAs: boolean, explicit = true, organization?: Organization): Promise<boolean> {
    if (!tab || tab.awaitingRemote || (explicit && this.prompting) || this.reloading.has(tab) ||
        this.restoring || (!explicit && tab.restorePending)) return Promise.resolve(false);
    const active = this.saving.get(tab);
    if (active) {
      if (!explicit || organization) return Promise.resolve(false);
      if (!active.queue || forceSaveAs) {
        this.showToast(this.t('save.retry'));
        return Promise.resolve(false);
      }
      active.queue();
      return active.task;
    }
    const oldKey = documentKey(tab);
    const remote = tab.remote ?? null;
    const capture = async () => {
      let expectedEdit = tab.editNumber ?? 0;
      for (let jobs = this.mdEditor.pendingImages(tab); jobs.length; jobs = this.mdEditor.pendingImages(tab)) {
        // Each completed import inserts its images in one editor transaction.
        expectedEdit += jobs.length;
        if ((await Promise.all(jobs)).includes(false)) return null;
      }
      return { content: tab.content, editNumber: tab.editNumber, expectedEdit };
    };
    // Keep only the last requested revision. Close and rename wait for both writes.
    let latest = capture();
    const queue = forceSaveAs || organization || tab.isDraft ? undefined : () => { latest = capture(); };
    const save = async () => {
      let last: SavePoint | undefined;
      for (;;) {
        const request = latest;
        const point = await request;
        if (!point) return false;
        if (request !== latest) {
          explicit = true;
          continue;
        }
        if (explicit && point.expectedEdit !== (point.editNumber ?? 0)) {
          this.showToast(this.t('save.retry'));
          return false;
        }
        if (!this.tabs.includes(tab) || this.restoring || (tab.remote ?? null) !== remote ||
            documentKey(tab) !== oldKey || (explicit ? this.prompting :
            this.external.has(tab) || this.discarded.has(tab) || tab.restorePending || !isDirty(tab))) return false;
        if (!last || point.editNumber !== last.editNumber) {
          const ok = tab.remote && !forceSaveAs ? await this.saveRemoteTab(tab, point)
            : await this.writeTab(tab, forceSaveAs, explicit, organization, point);
          if (!ok) return false;
          if (explicit) tab.restorePending = false;
          this.scheduleSaveSession();
          this.renderChrome();
        }
        try {
          await this.backups.saved(tab, oldKey, explicit);
        } catch (error) {
          this.showToast(this.t('backup.failed') + ' · ' + error);
        }
        if (request === latest) return true;
        last = point;
        explicit = true;
      }
    };
    const task = save().catch(err => {
      this.showToast(String(err));
      return false;
    }).finally(() => {
      this.saving.delete(tab);
      if (tab.filePath) this.checkLocalFiles([tab.filePath]);
      void this.promptExternal(tab);
    });
    this.saving.set(tab, { task, queue });
    return task;
  }

  private async organizeImages(): Promise<void> {
    if (this.organizing || this.prompting || this.closeToken || this.restoring || this.history?.isOpen) return;
    if (!this.syncActiveTabContentFromEditor()) return;
    const tab = this.getActiveTab();
    if (!tab.filePath || tab.remote || tab.restorePending || this.pendingWork([tab]).length || this.reloading.has(tab)) {
      this.showToast(this.t('images.saveFirst'));
      return;
    }
    if (this.external.has(tab)) {
      void this.promptExternal(tab, true);
      return;
    }
    const edit = tab.editNumber;
    this.organizing = true;
    try {
      const prepared = saveImages(tab.content, tab, true, false);
      const options = await chooseImageOrganization(tab.filePath, tab.imageSourceDirectory, prepared.images, this.language);
      if (!options) return;
      if (options.move) {
        options.links = verifyImagePaths(prepared.content, prepared.images.map(image => image.src));
        if (!options.links) throw Error(this.t('images.unverified'));
      }
      if (tab !== this.getActiveTab() || tab.editNumber !== edit || this.external.has(tab)) throw Error(this.t('backup.changed'));
      document.body.inert = true;
      const { days, count, mb } = this.backups.settings;
      const content = snapshotText(tab.content);
      if (content === undefined) throw Error(this.t('images.unverified'));
      options.backup = { content, name: this.t('images.before'), limits: { days, count, mb } };
      await this.saveTab(tab, false, true, { ...prepared, options });
    } catch (error) {
      this.showToast(String(error));
    } finally {
      document.body.inert = false;
      this.organizing = false;
      this.resumeFileOpens();
      void this.promptExternal(this.getActiveTab());
    }
  }

  private syncSavedImages(tab: NoteTab, written: string, urls: Map<string, string | undefined>): boolean {
    const submitted = tab.content;
    const imports = activeImports(tab);
    tab.content = written;
    if (!imports?.length) return false;
    const active = tab === this.getActiveTab();
    const replace = (src: string) => urls.get(src) ?? portableText(src, imports);
    const patched = this.mdEditor.updateSavedImages(tab, submitted, active && this.viewMode === 'render', replace);
    const history = this.sourceHistories.get(tab);
    if (history) {
      if (active && this.viewMode === 'source') history.rememberSelection(this.elSourceEditor);
      history.replaceImages(urls, imports, submitted, written);
    }
    return this.viewMode === 'render' && patched;
  }

  private async writeTab(tab: NoteTab, forceSaveAs: boolean, explicit: boolean, organization?: Organization,
                         { content: submitted, editNumber: edit }: SavePoint = tab): Promise<boolean> {
    const oldPath = tab.filePath;
    const remote = tab.remote;
    const bound = () => this.tabs.includes(tab) && tab.remote === remote && tab.filePath === oldPath;
    const current = () => bound() && tab.content === submitted && tab.editNumber === edit &&
      (tab !== this.getActiveTab() || !mathPopoverOpen());
    const selecting = forceSaveAs || !oldPath;
    if (!selecting && !tab.revision) {
      const baseline = await nativeBridge.readFile(oldPath);
      if (!bound()) return false;
      if (baseline && readBlankParagraphs(baseline.content) === tab.savedContent) {
        tab.revision = baseline.revision;
        tab.fileIdentity = baseline.fileIdentity;
        tab.historyIdentity = baseline.historyIdentity;
      }
    }
    const organize = organization?.options;
    const { images, content, imported } = organization ?? saveImages(submitted, tab, false, forceSaveAs);
    const relative = forceSaveAs ? imageReferences(content).map(i => i.src)
      .filter(src => !isWebImage(src) && !/^(?:\/|[\w+.-]+:)/.test(src)) : [];
    const request: SaveRequest = {
      filePath: oldPath,
      suggestedName: /\.md$/i.test(tab.title) ? tab.title : tab.title + '.md',
      content, forceSaveAs, images, organize,
      expectedRevision: selecting ? undefined : tab.revision ?? 'unknown',
      fileIdentity: selecting ? undefined : tab.fileIdentity,
    };
    do {
      const result = await nativeBridge.saveFile(request);
      if (!bound()) return false;
      if (!result.saved) {
        if (!result.conflict || !result.filePath || !result.revision || typeof result.content !== 'string') {
          if (!selecting && result.missing) {
            this.external.set(tab, { error: this.t('local.unavailable') });
            this.renderTabs();
          }
          if (result.error) this.showToast(result.error);
          return false;
        }
        const revision = result.revision;
        if (!selecting) {
          this.external.set(tab, { revision });
          this.renderTabs();
        }
        if (!current() || !explicit || this.prompting || organize || this.history?.isOpen) return false;
        this.prompting = true;
        let choice;
        try {
          choice = await askExternalChange({
            local: true, title: result.title ?? tab.title, host: result.filePath, language: this.language,
            onSave: true, targetOnly: selecting, backup: true, dirty: isDirty(tab),
          });
        } finally { this.finishPrompt(); }
        if (!current()) return false;
        if (choice === 'keep') {
          if (!selecting) this.dismissed.set(tab, revision);
          return false;
        }
        if (choice === 'saveAs') return this.writeTab(tab, true, explicit);
        if (choice === 'reload') {
          this.selectTab(tab.id);
          await this.reloadExternal(tab, revision);
          return false;
        }
        if (choice !== 'overwrite') return false;
        if (snapshotText(result.content) !== result.content) throw Error(this.t('backup.inlineOverwrite'));
        const target = selecting
          ? { ...tab, remote: null, isDraft: false, filePath: result.filePath, title: result.title ?? tab.title,
              historyIdentity: result.historyIdentity }
          : tab;
        await this.backups.create(target, 'beforeOverwrite', result.content);
        Object.assign(request, {
          filePath: result.filePath, forceSaveAs: false, isSaveAsTarget: selecting,
          expectedRevision: revision, fileIdentity: result.fileIdentity,
        });
        continue;
      }
      const unchanged = current();
      const priorDir = this.dirOf(oldPath);
      const rewritten = result.content ?? content;
      tab.remote = null;
      tab.filePath = result.filePath ?? oldPath;
      tab.title = result.title ?? tab.filePath?.split('/').pop() ?? tab.title;
      tab.isDraft = false;
      tab.savedContent = rewritten;
      tab.revision = result.revision;
      tab.fileIdentity = result.fileIdentity;
      tab.historyIdentity = result.historyIdentity;
      this.clearExternal(tab);
      const active = tab === this.getActiveTab();
      let reload = unchanged && rewritten !== submitted;
      if (unchanged) {
        if (reload && !organize) {
          const urls = new Map(imported.map((uri, i) => [uri, result.imagePaths?.[i]]));
          reload = !this.syncSavedImages(tab, rewritten, urls);
        } else tab.content = rewritten;
        // A pre-save snapshot can contain only clipboard placeholders. The
        // finalized relative links still need a timed or close snapshot.
        if (rewritten !== submitted && oldPath === tab.filePath) this.backups.markChanged(tab);
      } else if (this.autoSaveFiles) this.scheduleAutoSaveFile(tab);
      if (organize) {
        tab.imageSourceDirectory = undefined;
        tab.imageOrigins = undefined;
      }
      const dir = this.dirOf(tab.filePath);
      if (active) {
        this.mdEditor.setRemoteHost(null);
        this.mdEditor.setBaseDir(dir);
        if (reload) this.reloadKeepingPosition();
        else if (this.viewMode === 'render' && (dir !== priorDir || remote)) this.mdEditor.refreshImageLocations();
      }
      if (forceSaveAs && dir !== priorDir && relative.length) {
        if (priorDir) {
          const origins = tab.imageOrigins ?? {};
          tab.imageSourceDirectory ??= priorDir;
          tab.imageOrigins = Object.fromEntries(relative.map(src => [src, Object.hasOwn(origins, src) ? origins[src] : priorDir]));
        }
        this.showToast(this.t('images.crossDir'), this.t('images.organize'), () => {
          if (!this.tabs.includes(tab) || this.closeToken) return;
          this.selectTab(tab.id);
          void this.organizeImages();
        });
      }
      if (result.warning) this.showToast(result.warning);
      else if (organize) this.showToast(this.t('images.done'));
      this.updateStatusBar();
      return true;
    } while (current());
    return false;
  }

  private async exportActiveTab(format: 'pdf' | 'docx'): Promise<void> {
    this.toggleExportPopover(false);
    const tab = this.getActiveTab();
    if (!tab || tab.awaitingRemote || this.closeToken) return;
    const pending = this.mdEditor.pendingImages(tab);
    if (pending.length && (await Promise.all(pending)).includes(false)) return;
    if (this.getActiveTab() !== tab || this.closeToken || this.mdEditor.pendingImages(tab).length) return;
    if (tab.remote && !tab.remote.connectionId) { this.showToast(this.remoteUnavailable(tab)); return; }

    if (!this.syncActiveTabContentFromEditor()) return;
    this.mdEditor.setRemoteHost(tab.remote ? tab.remote.connectionId ?? 'offline' : null);
    this.mdEditor.setBaseDir(this.dirOf(tab.remote ? tab.remote.remotePath : tab.filePath));
    if (this.viewMode === 'source') this.mdEditor.loadTab(tab);

    const base = tab.title.replace(/\.(md|markdown|mdown|mkd|txt)$/i, '') || '未命名';
    const suggestedName = base + '.' + format;
    const result = format === 'pdf' ? await nativeBridge.exportPdf({
      html: this.mdEditor.getExportHTML(),
      remoteHostId: tab.remote?.connectionId ?? null,
      suggestedName,
      filePath: tab.filePath,
      accentColor: resolveTheme(this.theme).pdfAccentHex,
    }) : await nativeBridge.exportDocx({
      docJSON: this.mdEditor.getDocJSON(),
      suggestedName,
      filePath: tab.remote ? tab.remote.remotePath : tab.filePath,
      remoteHostId: tab.remote?.connectionId ?? null,
      options: {
        firstLineIndent: this.docxFirstLineIndent,
        stripColors: this.docxStripColors,
      },
    });

    if (result.exported && result.filePath) {
      this.showToast(
        this.t(format === 'pdf' ? 'toast.exportedPdf' : 'toast.exportedDocx', { name: result.title || suggestedName }),
        this.t('toast.reveal'),
        () => nativeBridge.revealInFinder(result.filePath!),
      );
    } else if (result.error) {
      const dialog = document.createElement('dialog');
      dialog.id = 'export-error';
      dialog.setAttribute('aria-labelledby', 'export-error-message');
      dialog.innerHTML = '<p id="export-error-message"></p><footer><button class="pill-btn primary" type="button">OK</button></footer>';
      dialog.querySelector('p')!.textContent = this.t('toast.exportFailed', { err: result.error });
      dialog.querySelector('button')!.onclick = () => dialog.close();
      dialog.onclose = () => dialog.remove();
      document.body.append(dialog);
      dialog.showModal();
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

  private offerSource(message: string): void {
    const tab = this.getActiveTab();
    this.showToast(this.t(message), this.t('mode.source'), () => {
      if (tab === this.getActiveTab()) this.setViewMode('source');
    });
    this.sourceHintVisible = true;
  }

  private showToast(message: string, actionLabel?: string, onAction?: () => void): void {
    this.sourceHintVisible = false;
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
    if (this.closeToken) return;
    if (files.length > 0) {
      this.openExternalFiles(files);
    }
  }

  private openFileTab(file: Pick<NoteTab, 'title' | 'content' | 'filePath' | 'remote'>): void {
    // Replace the empty draft itself, so even an empty file starts with fresh history.
    const current = this.getActiveTab();
    if (this.tabs.length === 1 && current.isDraft && !isDirty(current) && !current.content && !this.mdEditor.pendingImages(current).length) {
      this.backups.stop(current);
      this.tabs.pop();
    }
    const tab = { ...this.createDraftTab(), ...file, savedContent: file.content, isDraft: false };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    this.backups.bindLocal(tab);
  }

  async openExternalFiles(files: LocalFile[]): Promise<void> {
    if (!files.length || this.closeToken || this.history?.isOpen || this.organizing) return;
    // Wait before switching the active editor. A Finder rename can arrive during a write or reload.
    for (const file of files) {
      if (!file.fileIdentity) continue;
      const moved = this.tabs.find(t => t.filePath && t.filePath !== file.filePath &&
        (t.fileIdentity === file.fileIdentity || this.reloading.get(t)?.fileIdentity === file.fileIdentity));
      if (!moved) continue;
      const reload = this.reloading.get(moved);
      const pending = this.saving.get(moved)?.task ?? reload?.task;
      if (!pending) continue;
      const path = moved.filePath;
      await pending.catch(() => {}); // The original operation reports its own error.
      const fresh = await nativeBridge.readFile(file.filePath);
      if (!fresh || fresh.fileIdentity !== file.fileIdentity) {
        this.showToast(this.t('local.unavailable'));
        return this.openExternalFiles(files.filter(f => f !== file));
      }
      // Atomic external writes change the inode before their reload finishes.
      if (reload?.fileIdentity === fresh.fileIdentity && moved.filePath === path) {
        moved.fileIdentity = fresh.fileIdentity;
        moved.historyIdentity = fresh.historyIdentity;
      }
      return this.openExternalFiles(files.map(f => f === file ? fresh : f));
    }
    if (!this.syncActiveTabContentFromEditor()) return;
    for (const file of files) {
      const existing = this.tabs.find(t => t.filePath === file.filePath) ??
        this.tabs.find(t => file.fileIdentity && t.fileIdentity === file.fileIdentity &&
          (!file.historyIdentity || !t.historyIdentity || t.historyIdentity === file.historyIdentity));
      if (existing) {
        this.activeTabId = existing.id;
        if (existing.filePath !== file.filePath) {
          const previousKey = documentKey(existing);
          window.clearTimeout(this.fileTimers.get(existing));
          existing.filePath = file.filePath;
          existing.title = file.title;
          existing.historyIdentity = file.historyIdentity;
          this.backups.bindLocal(existing, { previousKey });
          this.clearExternal(existing);
          if (file.revision && file.revision === existing.revision && isDirty(existing) && this.autoSaveFiles) {
            this.scheduleAutoSaveFile(existing);
          }
          this.showToast(this.t('local.moved', {path: file.filePath}));
        }
        if (isNativeApp()) {
          if (file.revision) this.detectExternal(existing, { revision: file.revision });
        } else if (!isDirty(existing)) existing.content = existing.savedContent = file.content;
      } else {
        this.openFileTab({ ...file, content: readBlankParagraphs(file.content) });
      }
    }
    this.activateTab();
  }

  // ==================== View Modes, Theme, Sidebar ====================

  setViewMode(mode: EditorViewMode): void {
    if (mode === this.viewMode) return;
    if (mode === 'source' && this.formatPainterMode !== 'off') {
      this.deactivateFormatPainter(false);
    }
    if (!this.syncActiveTabContentFromEditor()) return;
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
    this.sidebarOpen = this.immersiveMode || !this.sidebarOpen;
    if (this.immersiveMode) return this.toggleImmersiveMode(false);
    this.applySidebarState();
    this.scheduleSaveSession();
  }

  private applySidebarState(): void {
    const visible = this.sidebarOpen && !this.immersiveMode;
    this.elSidebar.classList.toggle('collapsed', !visible);
    this.elCanvas.classList.toggle('full-width', !visible);
    this.elBtnSidebar.classList.toggle('active', visible);
    this.elBtnSidebarPeek.classList.toggle('hidden', visible);
  }

  toggleImmersiveMode(forceState?: boolean): void {
    const next = forceState ?? !this.immersiveMode;
    if (next === this.immersiveMode) return;
    this.immersiveMode = next;

    this.applyImmersiveState();
    this.applySidebarState();
    this.applyFormatBarState();
    this.scheduleSaveSession();
  }

  private applyImmersiveState(): void {
    document.body.classList.toggle('is-immersive', this.immersiveMode);
    this.elBtnFocusMode.classList.toggle('active', this.immersiveMode);
    this.elBtnFocusMode.title = this.t(this.immersiveMode ? 'tip.exitFocus' : 'tip.focus');
    this.elBtnFocusMode.setAttribute('aria-label', this.elBtnFocusMode.title);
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
    this.formatBarOpen = forceState ?? (this.immersiveMode || !this.formatBarOpen);
    if (this.formatBarOpen && this.immersiveMode) return this.toggleImmersiveMode(false);
    this.applyFormatBarState();
    this.updateFormatBarState();
    this.scheduleSaveSession();
  }

  private applyFormatBarState(): void {
    const visible = this.formatBarOpen && !this.immersiveMode && this.viewMode === 'render';
    this.elFormatBar.classList.toggle('hidden', !visible);
    this.elCanvas.classList.toggle('has-format-bar', visible);
    this.elBtnFormatBar.classList.toggle('active', this.formatBarOpen && !this.immersiveMode);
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
    this.applyImmersiveState();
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
      this.broadcastPrefs({ theme: def.id });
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
            <span class="theme-card-name" data-i18n="theme.${t.id}"></span>
            <span class="theme-card-sub" data-i18n="theme.${t.id}.subtitle"></span>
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
    this.elAutoReload.checked = this.autoReload;
    this.elWatchLocal.checked = this.watchLocalFiles;
    this.elToggleAutoSave.checked = this.autoSaveFiles;
    this.elToggleDocxIndent.checked = this.docxFirstLineIndent;
    this.elToggleDocxStripColors.checked = this.docxStripColors;
  }

  // ==================== Local version snapshots ====================

  private broadcastPrefs(changes: Partial<Record<keyof PersistedSession, unknown>>): void {
    void nativeBridge.broadcastPrefs(changes).then(ok => {
      if (ok === false) this.showToast(this.t('settings.writeFailed'));
    });
  }

  private showSSHSettings(): void {
    renderSSHSettings(this.language, this.monitor.settings, changes => {
      this.monitor.configure({ ...this.monitor.settings, ...changes });
      this.showSSHSettings();
      this.updateLiveWatchUI();
      this.scheduleSaveSession();
      this.broadcastPrefs({ ssh: changes });
    });
  }

  private showBackupSettings(): void {
    renderBackupSettings(this.language, this.backups.settings, changes => {
      this.backups.configure({ ...this.backups.settings, ...changes }, this.tabs);
      this.showBackupSettings();
      this.scheduleSaveSession();
      this.broadcastPrefs({ backup: changes });
    });
  }

  private updateBackupStatus(tab: NoteTab): void {
    const badge = document.getElementById('backup-status')!;
    const { last, error: backupError, bindingError } = this.backups.status(tab);
    const error = bindingError || backupError;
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
    if (!tab || tab.awaitingRemote || this.history?.isOpen || this.closeToken || this.prompting || this.organizing || this.reloading.has(tab)) return;
    if (tab.remote && !tab.remote.connectionId) { this.showToast(this.remoteUnavailable(tab)); return; }
    if (!isNativeApp()) {
      this.showToast(this.t('backup.desktop'));
      return;
    }
    this.toggleThemePopover(false);
    this.toggleExportPopover(false);
    this.closeSettings();
    if (!this.syncActiveTabContentFromEditor()) return;
    const key = documentKey(tab);
    const current = tab.content;
    const settings = this.backups.settings;
    const assertCurrent = () => {
      if (tab.remote && settings !== this.backups.settings) throw Error(this.t('backup.settingsChanged'));
      if (this.closeToken || tab !== this.getActiveTab() || key !== documentKey(tab) || tab.content !== current || this.saving.has(tab) || mathPopoverOpen()) {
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
        this.history ??= new VersionHistory(() => void this.promptExternal(this.getActiveTab()));
        assertCurrent();
      } catch (error) {
        this.showToast(String(error));
        return;
      }
    }
    this.history.open({
      key, title: tab.title, language: this.language, current: snapshotText(current) ?? current,
      canCreate: this.backups.allowed(tab), disabledReason: this.t('backup.remoteDisabled'),
      list: async requested => {
        await this.backups.ready(tab);
        assertCurrent();
        const versions = await this.backups.list(requested, requested === key ? tab.historyIdentity : undefined);
        assertCurrent();
        if (requested === key && tab === this.getActiveTab()) {
          this.backups.status(tab).last = versions[0];
          this.updateBackupStatus(tab);
        }
        return versions;
      },
      documents: async () => {
        await this.backups.ready(tab);
        assertCurrent();
        const entries = await this.backups.documents(key);
        assertCurrent();
        return entries;
      },
      read: async (requested, id) => {
        assertCurrent();
        const value = await this.backups.read(requested, id, requested === key ? tab.historyIdentity : undefined);
        assertCurrent();
        return value;
      },
      create: async (name, note) => {
        assertCurrent();
        await this.backups.create(tab, 'manual', current, name, note);
        assertCurrent();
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
        if (!this.syncActiveTabContentFromEditor()) return;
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

  private pendingWork(tabs: NoteTab[]) {
    return tabs.flatMap(tab => {
      const save = this.saving.get(tab)?.task;
      const pending = this.mdEditor.pendingImages(tab);
      return save ? [...pending, save] : pending;
    });
  }

  private stopDiscardedWrites(batch: CloseBatch): void {
    batch.stopDiscardedWrites(tab => {
      this.discarded.add(tab);
      window.clearTimeout(this.fileTimers.get(tab));
    });
  }

  private applyClose(batch: CloseBatch, choice: CloseChoice) {
    if (choice === 'discard') this.stopDiscardedWrites(batch);
    return batch.apply(choice, () => this.tabs, this.backups,
      tab => this.saveTab(tab, false, true), tab => this.selectTab(tab.id), this.t('backup.failed'));
  }

  private async windowClose(phase: string, token: string, choice: CloseChoice) {
    if (phase === 'cancel') {
      if (this.closeToken === token) {
        if (choice === 'discard' && this.closeBatch) this.stopDiscardedWrites(this.closeBatch);
        this.closeBatch?.cancel();
        this.closeBatch = undefined;
        this.closeToken = undefined;
        this.backups.resume(this.tabs);
        this.frozen = false;
        document.body.inert = false;
        this.resumeFileOpens();
        this.scheduleSaveSession();
        this.deferredLocal.clear();
        this.checkLocalFiles();
      }
      return { ok: true };
    }
    if (phase === 'inspect') {
      if (this.closeToken || this.restoring || this.organizing || this.prompting) return { ok: false, warning: this.t('close.busy') };
      this.closeToken = token;
      const settings = this.backups.beginClose(this.tabs);
      if (!this.syncActiveTabContentFromEditor()) return { ok: false };
      const completed = await Promise.all(this.pendingWork(this.tabs));
      if (this.closeToken !== token || completed.includes(false) || this.pendingWork(this.tabs).length) return { ok: false };
      this.closeBatch = new CloseBatch(token, [...this.tabs], true, settings);
      return { ok: true, dirty: this.tabs.filter(isDirty).map(t => changedDocument(t, this.backups)), language: this.language };
    }
    const batch = this.closeBatch;
    if (!batch || this.closeToken !== token || batch.token !== token || this.pendingWork(this.tabs).length || mathPopoverOpen()) return { ok: false };
    if (phase === 'apply') {
      if (choice === 'save' && this.tabs.some(isDirty)) {
        this.history?.close();
        this.closeSettings();
      }
      return this.applyClose(batch, choice);
    }
    if (phase === 'verify' && batch.verified(this.tabs)) {
      this.frozen = true;
      document.body.inert = true;
      this.cancelSessionSave();
      return { ok: true, session: this.sessionSnapshot() };
    }
    return { ok: false };
  }

  // ==================== Settings Center ====================

  private get activeOverlay() {
    return this.overlays.find(dialog => dialog.open);
  }

  private showOverlay(dialog: HTMLDialogElement): void {
    this.mdEditor.cancelImageResize?.();
    dialog.showModal();
  }

  private hideOverlay(dialog: HTMLDialogElement): void {
    // The close event can arrive after the same form has been reopened.
    dialog.querySelectorAll('input').forEach(field => this.fieldHistories.delete(field));
    dialog.close();
  }

  private dismissOverlay(dialog: HTMLDialogElement): void {
    if (dialog === this.elUpdateModalOverlay) this.closeUpdateModal();
    else if (dialog === this.elSshModalOverlay) this.closeSshModal();
    else this.closeSettings();
  }

  openSettings(tabName: 'appearance' | 'files' | 'system' | 'about' = 'appearance'): void {
    this.toggleThemePopover(false);
    this.toggleExportPopover(false);
    this.showOverlay(this.elSettingsOverlay);
    this.elBtnSettings.classList.add('active');
    this.selectSettingsTab(tabName);
    this.applyTypographySettings();
    this.elToggleFormatBar.checked = this.formatBarOpen;
    void this.refreshNativeSettings();
  }

  closeSettings(): void {
    if (!this.elSettingsOverlay.open) return;
    this.hideOverlay(this.elSettingsOverlay);
    this.elBtnSettings.classList.remove('active');
    void this.promptExternal(this.getActiveTab());
    this.focusEditor();
  }

  private selectSettingsTab(tabName: string): void {
    if (tabName !== this.activeSettingsTab) this.elSettingsOverlay.querySelector('.settings-body')!.scrollTop = 0;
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
    // Measuring with height:auto briefly shrinks the page and can undo a search jump.
    const { scrollTop } = this.elEditorScroll;
    this.elSourceEditor.style.height = 'auto';
    this.elSourceEditor.style.height = `${Math.max(this.elEditorScroll.clientHeight - 120, this.elSourceEditor.scrollHeight)}px`;
    this.elEditorScroll.scrollTop = scrollTop;
  }

  private editSelection(command: 'toggleTaskList' | 'insertTable'): void {
    const focused = document.activeElement;
    if (this.getActiveTab()?.awaitingRemote || mathPopoverOpen() || this.activeOverlay ||
        (focused !== this.elSourceEditor && focused?.matches('input, textarea, select'))) return;
    if (this.viewMode === 'render') this.mdEditor[command]();
    else this.editSource(command);
  }

  private editSource(command: 'toggleTaskList' | 'insertTable' | 'indent' | 'outdent'): void {
    const input = this.elSourceEditor;
    if (input.readOnly) return;
    const tab = this.getActiveTab();
    const history = this.sourceHistories.get(tab);
    const { value, selectionStart: start, selectionEnd: end, selectionDirection } = input;
    // Textareas expose only LF. Preserve each existing line ending on disk.
    const endings = tab.content.includes('\r') ? tab.content.match(/\r\n?|\n/g) : null;
    history?.rememberSelection(input, true);
    if (command === 'insertTable') {
      const before = !start || value.endsWith('\n\n', start) ? '' : value[start - 1] === '\n' ? '\n' : '\n\n';
      const after = end === value.length || value.startsWith('\n\n', end) ? '' : value[end] === '\n' ? '\n' : '\n\n';
      const table = before + '|   |   |   |\n| --- | --- | --- |\n|   |   |   |\n|   |   |   |' + after;
      if (endings) {
        const row = value.slice(0, start).split('\n').length - 1;
        const removed = value.slice(start, end).split('\n').length - 1;
        const eol = endings[row] ?? endings[row - 1];
        endings.splice(row, removed, ...Array(table.split('\n').length - 1).fill(eol));
      }
      input.setRangeText(table, start, end, 'start');
      const cell = start + before.length + 2;
      input.setSelectionRange(cell, cell);
    } else if (start === end && command === 'indent') {
      input.setRangeText('  ', start, end, 'end');
    } else {
      const from = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
      // An end at column zero belongs to the previous line.
      const newline = value.indexOf('\n', Math.max(start, end - 1));
      const to = newline < 0 ? value.length : newline;
      const lines = value.slice(from, to).split('\n');
      const task = /^([ \t]*)[-*+] \[[ xX]\](?: |$)/;
      const remove = command === 'toggleTaskList' && lines.every(line => !line.trim() || task.test(line));
      const changed = lines.map(line => {
        if (command === 'indent') return '  ' + line;
        if (command === 'outdent') return line.replace(/^(?:\t| {1,2})/, '');
        if (!line.trim() && lines.length > 1) return line;
        if (task.test(line)) return remove ? line.replace(task, '$1') : line;
        return line.replace(/^([ \t]*)(?:[-*+] )?/, '$1- [ ] ');
      });
      const text = changed.join('\n');
      if (text === value.slice(from, to)) return;
      const left = Math.max(from, start + changed[0].length - lines[0].length);
      const right = Math.max(left, from + text.lastIndexOf('\n') + 1, end + text.length - (to - from));
      input.setRangeText(text, from, to);
      input.setSelectionRange(left, right, selectionDirection);
    }
    let line = 0;
    const raw = endings ? input.value.replace(/\n/g, () => endings[line++]) : input.value;
    history?.record(input, command, raw);
    this.autoResizeSourceEditor();
    this.handleContentChanged(tab, raw);
  }

  private applyHistory(action: 'undo' | 'redo'): void {
    const focused = document.activeElement;
    // WebKit's page-wide undo can reach an edit made in a different tab
    // after replacing a dragged selection. Keep Find's history local.
    if (focused instanceof HTMLInputElement && focused === this.elFindInput) {
      if (this.fieldHistories.get(focused)?.move(action, focused)) this.runSearch(0);
      return;
    }
    if (this.activeOverlay) {
      if (focused instanceof HTMLInputElement) this.fieldHistories.get(focused)?.move(action, focused);
      return;
    }
    if (focused !== this.elSourceEditor && focused?.matches('input, textarea')) {
      document.execCommand(action);
      return;
    }
    if (this.viewMode === 'render') {
      this.mdEditor.editor.commands[action]();
    } else {
      const tab = this.getActiveTab();
      const history = this.sourceHistories.get(tab);
      if (!history?.move(action, this.elSourceEditor)) return;
      this.autoResizeSourceEditor();
      this.handleContentChanged(tab, history.text);
    }
  }

  // ==================== Find Bar ====================

  toggleFind(forceState?: boolean): void {
    this.findOpen = forceState ?? !this.findOpen;
    this.elFindBar.classList.toggle('hidden', !this.findOpen);
    this.elBtnFind.classList.toggle('active', this.findOpen);

    if (this.findOpen) {
      if (this.fieldHistories.get(this.elFindInput)?.text !== this.elFindInput.value) {
        this.fieldHistories.set(this.elFindInput, new SourceHistory(this.elFindInput.value));
      }
      this.elFindInput.focus();
      this.elFindInput.select();
      this.runSearch(0);
    } else {
      // Tiptap focuses on the next frame. A hidden search field must not receive Undo.
      this.elFindInput.blur();
      this.fieldHistories.delete(this.elFindInput);
      this.search = this.mdEditor.setSearch('', 0);
      this.focusEditor();
    }
  }

  private runSearch(index?: number): void {
    const query = this.elFindInput.value;
    if (this.viewMode === 'render') {
      this.search = index === undefined ? this.mdEditor.search : this.mdEditor.setSearch(query, index);
    } else {
      this.search = findText(this.elSourceEditor.value, query, index ?? this.search.activeIndex);
      const target = this.search.matches[this.search.activeIndex];
      // Typing refreshes the count without moving the caret to a match.
      if (target && index !== undefined) {
        this.elSourceEditor.setSelectionRange(target.from, target.to);
        this.scrollSourceTo(target.from);
      }
    }
    const total = this.search.matches.length;
    this.elFindCount.textContent = `${total ? this.search.activeIndex + 1 : 0} / ${total}`;
  }

  private scrollSourceTo(position: number): void {
    const input = this.elSourceEditor, scroll = this.elEditorScroll;
    if (scroll.scrollHeight <= scroll.clientHeight) return;
    // The textarea expands to its content. Measure wrapped lines without changing its value or focus.
    const measure = input.cloneNode(false) as HTMLTextAreaElement;
    measure.removeAttribute('id');
    measure.style.cssText = 'position:absolute;visibility:hidden;height:0;min-height:0;overflow:hidden';
    measure.style.width = input.offsetWidth + 'px';
    measure.value = input.value.slice(0, position) + '\u200b';
    input.after(measure);
    const y = input.getBoundingClientRect().top - scroll.getBoundingClientRect().top + measure.scrollHeight;
    measure.remove();
    if (y < 30 || y > scroll.clientHeight) scroll.scrollTop += y - scroll.clientHeight / 2;
  }

  // ==================== Rendering Chrome ====================

  private renderChrome(): void {
    this.renderTabs();
    this.renderSidebarFiles();
    this.updateOutline();
    this.updateStatusBar();
  }

  private renderTabs(): void {
    this.registerFiles();
    const previous = this.elTabsStrip.querySelector<HTMLElement>('.active')?.dataset.tabId;
    this.elTabsStrip.innerHTML = '';
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      const isActive = tab.id === this.activeTabId;
      const dirty = isDirty(tab);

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
        const blocked = phase === 'online' && !tab.remote.connectionId;
        badge.title = blocked ? this.t('ssh.blocked') : this.connectionLabel(hostId);
        if (phase !== 'online' || blocked) {
          badge.classList.add(phase === 'connecting' ? 'connecting' : 'offline');
          badge.textContent = (phase === 'connecting' ? '… ' : '⊘ ') + hostAlias;
        }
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
            if (tab.remote && !tab.remote.connectionId) this.showToast(this.remoteUnavailable(tab));
            else void this.promptExternal(tab, true);
          };
          el.querySelector('.tab-title')!.before(button);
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
    if (previous !== this.activeTabId) {
      this.elTabsStrip.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
    const tab = this.tabs.find(t => t.id === tabId);
    this.elOrganize.disabled = !tab?.filePath || !!tab.remote;
    const menuH = 182;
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
        badge.dataset.i18n = 'sidebar.draft';
        badge.textContent = this.t('sidebar.draft');
        item.appendChild(badge);
      }

      item.addEventListener('click', () => this.selectTab(tab.id));
      this.elFilesList.appendChild(item);
    }
  }

  private extractOutlineFromSource(markdown: string): OutlineItem[] {
    const items: OutlineItem[] = [];
    let offset = 0;
    try {
      for (const token of documentTokens(markdown)) {
        if (token.type === 'heading' && token.text && token.depth) {
          // The lexer omits duplicate reference definitions from the token stream.
          const actual = markdown.indexOf(token.raw ?? '', offset);
          if (actual >= 0) offset = actual;
          items.push({ id: `src-${offset}`, level: token.depth, text: token.text.trim(), pos: offset });
        }
        offset += token.raw?.length ?? 0;
      }
    } catch {
      // A parser error must leave the source editable.
      return [];
    }
    return items;
  }

  private updateOutline(): void {
    const items =
      this.viewMode === 'render' ? this.mdEditor.extractOutline() : this.extractOutlineFromSource(this.elSourceEditor.value);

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
          this.scrollSourceTo(item.pos);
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

  private updateDraftStatus(tab: NoteTab): void {
    this.elStatusPath.textContent = this.t(this.sessionFailed ? 'status.sessionFailed' :
      this.savedDrafts.get(tab.id) === tab.content ? 'status.draft' : 'status.draftPending');
  }

  private updateStatusBar(): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    const dirty = isDirty(tab);
    this.updateBackupStatus(tab);

    this.elStatusDot.classList.toggle('saved', !dirty && !tab.isDraft);
    if (tab.remote) {
      this.elStatusPath.textContent = dirty
        ? `SSH · ${tab.remote.hostAlias}:${tab.remote.remotePath} · ${this.t('status.unsaved')}`
        : `SSH · ${tab.remote.hostAlias}:${tab.remote.remotePath} · ${this.t('status.saved')}`;
      if (!tab.remote.connectionId || tab.awaitingRemote) {
        this.elStatusDot.classList.remove('saved');
        this.elStatusPath.textContent = 'SSH · ' + tab.remote.hostAlias + ' · ' +
          (this.monitor.phase(tab.remote.hostId) === 'online' && !tab.remote.connectionId ? this.t('ssh.blocked') : this.connectionLabel(tab.remote.hostId))
          + (dirty ? ' · ' + this.t('status.unsaved') : '');
      }
    } else if (tab.filePath) {
      const compactPath = tab.filePath.replace(/^\/Users\/[^/]+/, '~');
      this.elStatusPath.textContent = dirty
        ? `${compactPath} · ${this.t('status.unsaved')}`
        : `${compactPath} · ${this.t('status.saved')}`;
    } else {
      this.updateDraftStatus(tab);
    }
    this.updateLiveWatchUI();
    const words = this.countWordsFromPlain(this.mdEditor.getPlainText(this.viewMode === 'source' ? tab.content : undefined));
    this.elStatusWords.textContent = this.t('status.words', { n: words });
  }

  private updateTableBar(): void {
    const show = this.viewMode === 'render' && this.mdEditor.isInTable();
    this.elTableBar.classList.toggle('hidden', !show);
  }

  // ==================== Event Bindings ====================

  private bindEvents(): void {
    new ResizeObserver(() => {
      if (this.viewMode === 'source') this.autoResizeSourceEditor();
    }).observe(this.elEditorScroll);
    document.addEventListener('mathpopoverclose', () => void this.promptExternal(this.getActiveTab()));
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
      void this.exportActiveTab('docx');
    });
    document.getElementById('btn-export-pdf-opt')!.addEventListener('click', () => {
      void this.exportActiveTab('pdf');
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
    this.elBtnSettings.addEventListener('click', () => this.openSettings());
    document.getElementById('btn-settings-close')!.addEventListener('click', () => this.closeSettings());
    for (const dialog of this.overlays) {
      dialog.oncancel = e => { e.preventDefault(); this.dismissOverlay(dialog); };
      dialog.addEventListener('focusin', ({target}) => {
        if (target instanceof HTMLInputElement && target.type !== 'checkbox' &&
            this.fieldHistories.get(target)?.text !== target.value) {
          this.fieldHistories.set(target, new SourceHistory(target.value));
        }
      });
      dialog.addEventListener('mousedown', e => {
        if (e.target === dialog) this.dismissOverlay(dialog);
      });
    }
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
        this.broadcastPrefs({ language: val });
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-font-size button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.fontSize as EditorFontSize | undefined;
        if (!val) return;
        this.fontSize = val;
        this.applyTypographySettings();
        this.scheduleSaveSession();
        this.broadcastPrefs({ fontSize: val });
      });
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-editor-width button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.editorWidth as EditorWidth | undefined;
        if (!val) return;
        this.editorWidth = val;
        this.applyTypographySettings();
        this.scheduleSaveSession();
        this.broadcastPrefs({ editorWidth: val });
      });
    });

    this.elToggleFormatBar.addEventListener('change', () => {
      this.toggleFormatBar(this.elToggleFormatBar.checked);
    });

    for (const toggle of [this.elAutoReload, this.elWatchLocal]) {
      toggle.addEventListener('change', () => {
        this.autoReload = this.elAutoReload.checked;
        this.watchLocalFiles = this.elWatchLocal.checked;
        this.registerFiles();
        this.checkLocalFiles();
        this.scheduleSaveSession();
        this.broadcastPrefs(toggle === this.elAutoReload ? { autoReload: this.autoReload } : { watchLocalFiles: this.watchLocalFiles });
      });
    }
    this.elToggleAutoSave.addEventListener('change', () => {
      this.autoSaveFiles = this.elToggleAutoSave.checked;
      this.scheduleSaveSession();
      this.broadcastPrefs({ autoSaveFiles: this.autoSaveFiles });
    });

    this.elToggleDocxIndent.addEventListener('change', () => {
      this.docxFirstLineIndent = this.elToggleDocxIndent.checked;
      this.scheduleSaveSession();
      this.broadcastPrefs({ docxFirstLineIndent: this.docxFirstLineIndent });
    });

    this.elToggleDocxStripColors.addEventListener('change', () => {
      this.docxStripColors = this.elToggleDocxStripColors.checked;
      this.scheduleSaveSession();
      this.broadcastPrefs({ docxStripColors: this.docxStripColors });
    });

    // Tab context menu actions
    this.elOrganize.addEventListener('click', () => {
      const id = this.contextMenuTabId;
      this.closeTabContextMenu();
      if (id) {
        this.selectTab(id);
        void this.organizeImages();
      }
    });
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
        this.showToast(this.t('toast.updatedNotesDir'));
      }
    });
    document.getElementById('btn-open-pdf-dir')!.addEventListener('click', () => {
      if (this.nativeSettings?.pdfDir) nativeBridge.openFolder(this.nativeSettings.pdfDir);
    });
    document.getElementById('btn-change-pdf-dir')!.addEventListener('click', async () => {
      const path = await nativeBridge.choosePdfDir();
      if (path) {
        await this.refreshNativeSettings();
        this.showToast(this.t('toast.updatedPdfDir'));
      }
    });
    document.getElementById('btn-open-docx-dir')!.addEventListener('click', () => {
      if (this.nativeSettings?.docxDir) nativeBridge.openFolder(this.nativeSettings.docxDir);
    });
    document.getElementById('btn-change-docx-dir')!.addEventListener('click', async () => {
      const path = await nativeBridge.chooseDocxDir();
      if (path) {
        await this.refreshNativeSettings();
        this.showToast(this.t('toast.updatedDocxDir'));
      }
    });
    this.elBtnSetDefaultApp.addEventListener('click', async () => {
      const res = await nativeBridge.setDefaultMarkdownApp();
      if (res) {
        this.renderNativeSettings(res);
        this.showToast(res.ok ? this.t('toast.defaultAppOk') :
          this.t('toast.defaultAppFail', { err: res.error || (this.language === 'en' ? 'Unknown error' : '未知错误') }));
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
      const tab = this.getActiveTab();
      if (tab?.remote?.connectionId && this.viewMode === 'render' &&
          (!this.activeSshHostId || this.activeSshHostId === tab.remote.hostId)) {
        this.mdEditor.retryFailedImages();
        if (!this.monitor.settings.images) void this.monitor.refreshImages(tab);
      }
      if (this.activeSshHostId) {
        this.monitor.refresh(this.activeSshHostId);
        void this.resumeHostTabs(this.activeSshHostId);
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
    this.elBtnSshNewMd.addEventListener('click', () => this.createNewRemoteMarkdown());
    document.getElementById('btn-ssh-modal-close')!.addEventListener('click', () => this.closeSshModal());
    document.getElementById('btn-ssh-add-cancel')!.addEventListener('click', () => this.closeSshModal());
    document.getElementById('btn-ssh-pw-cancel')!.addEventListener('click', () => this.closeSshModal());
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
    this.elBtnUpdateInstall.addEventListener('click', () => void this.startInstallUpdate());
    this.elModeRender.addEventListener('click', () => this.setViewMode('render'));
    this.elModeSource.addEventListener('click', () => this.setViewMode('source'));

    const trackHistory = (e: Event) => {
      const { target, inputType, isComposing } = e as InputEvent;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      const history = target instanceof HTMLInputElement ? this.fieldHistories.get(target) :
        target === this.elSourceEditor ? this.sourceHistories.get(this.getActiveTab()) : undefined;
      if (!history) return;
      if (e.type === 'input') {
        history.record(target, isComposing ? 'insertCompositionText' : inputType);
      } else if (inputType === 'historyUndo' || inputType === 'historyRedo') {
        e.preventDefault();
        this.applyHistory(inputType === 'historyUndo' ? 'undo' : 'redo');
      } else if (e.type === 'compositionstart' || !isComposing) {
        history.rememberSelection(target, e.type === 'compositionstart');
      }
    };
    for (const surface of [this.elSourceEditor, this.elFindInput, ...this.overlays]) {
      surface.addEventListener('compositionstart', trackHistory);
      surface.addEventListener('beforeinput', trackHistory);
      surface.addEventListener('input', trackHistory);
    }
    this.elSourceEditor.addEventListener('input', () => {
      this.autoResizeSourceEditor();
      const tab = this.getActiveTab();
      this.handleContentChanged(tab, this.sourceHistories.get(tab)?.text);
    });

    // Tab indentation in source mode
    this.elSourceEditor.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || e.isComposing || this.elSourceEditor.readOnly || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      this.editSource(e.shiftKey ? 'outdent' : 'indent');
    });

    // Find bar interactions
    this.elFindInput.addEventListener('input', () => this.runSearch(0));
    this.elFindInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.runSearch(this.search.activeIndex + (e.shiftKey ? -1 : 1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.toggleFind(false);
      }
    });
    document.getElementById('find-prev')!.addEventListener('click', () => this.runSearch(this.search.activeIndex - 1));
    document.getElementById('find-next')!.addEventListener('click', () => this.runSearch(this.search.activeIndex + 1));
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
      if (this.prompting || this.organizing || this.closeToken) return;
      if (this.history?.isOpen) return;
      const mod = e.metaKey || e.ctrlKey;
      const overlay = this.activeOverlay;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && (key === 'z' || key === 'y')) {
        // Tiptap handles its own shortcuts first. Don't fall through to page-wide undo.
        if (e.defaultPrevented || e.isComposing) return;
        if (!overlay && e.target !== this.elSourceEditor && e.target !== this.elFindInput &&
            e.target instanceof Element && e.target.matches('input, textarea')) return;
        e.preventDefault();
        this.applyHistory(key === 'y' || e.shiftKey ? 'redo' : 'undo');
        return;
      }
      if (overlay) {
        if (!e.isComposing && (e.key === 'Escape' || (mod && e.key === ',' && overlay === this.elSettingsOverlay))) {
          e.preventDefault();
          this.dismissOverlay(overlay);
        }
        return;
      }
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
      if (e.altKey && !e.shiftKey && (e.code === 'KeyC' || key === 'c')) {
        e.preventDefault();
        this.activateFormatPainter('single');
      } else if (e.altKey && !e.shiftKey && (e.code === 'KeyV' || key === 'v')) {
        e.preventDefault();
        this.applyCopiedFormatFromShortcut();
      } else if (key === ',' && !e.shiftKey) {
        e.preventDefault();
        this.openSettings();
      } else if (e.altKey && !e.shiftKey && (e.code === 'KeyT' || key === 't')) {
        e.preventDefault();
        this.editSelection('insertTable');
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
        void this.exportActiveTab('docx');
      } else if (key === 'e' && e.shiftKey) {
        e.preventDefault();
        void this.exportActiveTab('pdf');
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
        this.editSelection('toggleTaskList');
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
    const request = ++this.hostsRequest;
    const unchanged = this.monitor.trackConnections();
    const hosts = await nativeBridge.sshListHosts().catch(() => null);
    if (this.hostsRequest !== request || this.frozen) return;
    if (!hosts) {
      this.showToast(this.t('ssh.hostReadFailed'));
      return;
    }
    const fresh = hosts.filter(host => unchanged(host.id));
    this.sshHosts = [...fresh, ...this.sshHosts.filter(host => !unchanged(host.id))];
    for (const host of fresh) {
      const phase = this.monitor.phase(host.id);
      if (host.connected && phase !== 'connecting') this.monitor.set(host.id, 'online', 0, host);
      else if (!host.connected && phase === 'online') this.monitor.verify(host.id);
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
      const phase = this.monitor.phase(host.id);
      const online = phase === 'online';
      const current = () => row.isConnected && this.sshPopoverOpen && this.sshHosts.includes(host) &&
        this.monitor.phase(host.id) === phase;
      row.className = `ssh-host-row${host.id === this.activeSshHostId ? ' active' : ''}`;

      const led = document.createElement('span');
      led.className = `ssh-led${online ? ' connected' : ''}`;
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
      tag.className = `ssh-host-tag${online ? ' connected' : ''}`;
      tag.textContent = phase === 'stopped'
        ? (host.source === 'ssh_config' ? 'config' : 'custom') : this.connectionLabel(host.id);
      badges.appendChild(tag);

      if (online) {
        const disc = document.createElement('button');
        disc.type = 'button';
        disc.className = 'ssh-row-btn';
        disc.title = this.language === 'en' ? 'Disconnect' : '断开连接';
        disc.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
        disc.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!current()) return;
          void this.toggleSshHostPopover(false);
          void this.disconnectSshHost(host);
        });
        badges.appendChild(disc);
      } else if (phase !== 'connecting' && !host.connected && host.source === 'custom') {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'ssh-row-btn';
        del.title = this.language === 'en' ? 'Delete host' : '删除主机';
        del.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!current()) return;
          del.disabled = true;
          const res = await nativeBridge.sshRemoveHost(host.id);
          if (!res.ok) {
            del.disabled = false;
            this.showToast(this.t('ssh.hostDeleteFailed'));
            await this.refreshSshHosts();
            return;
          }
          this.sshHosts = res.hosts ?? this.sshHosts.filter(h => h.id !== host.id);
          this.stopSshHost(host.id);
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

  private stopSshHost(id: string): void {
    if (this.activeSshHostId === id) {
      this.activeSshHostId = null;
      this.clearSshDirectory();
      this.renderSshHostBar();
    }
    this.monitor.set(id, 'stopped');
  }

  private clearSshDirectory(): void {
    this.directoryRequest++;
    this.sshEntries = [];
    this.elSshPathBar.classList.add('hidden');
    this.elSshCurPath.textContent = this.elSshCurPath.title = '';
    this.elBtnSshRefresh.classList.remove('spinning');
    this.renderSshPins();
    this.renderSshTree();
  }

  private async disconnectSshHost(host: SSHHostInfo): Promise<void> {
    this.stopSshHost(host.id);
    await nativeBridge.sshDisconnect(host.id);
    this.showToast(this.t('ssh.disconnected', { host: host.alias }));
    await this.refreshSshHosts();
  }

  private async connectToSshHost(hostId: string, password?: string, saveToKeychain = true): Promise<void> {
    const host = this.sshHosts.find((h) => h.id === hostId);
    const alias = host?.alias || hostId;
    if (hostId !== this.activeSshHostId) {
      this.activeSshDir = '~';
      this.directoryIdentity = undefined;
    }
    const attempt = {};
    this.connecting.set(hostId, attempt);
    this.hostsRequest++;
    this.activeSshHostId = hostId;
    this.monitor.set(hostId, 'connecting');
    this.elSshHostLabel.textContent = alias;
    this.elSshHostLed.classList.remove('connected');
    this.elSshHostLed.classList.add('connecting');
    this.showToast(this.t('ssh.connecting', { host: alias }));

    const res = await nativeBridge.sshConnect({ hostId, password, saveToKeychain });
    if (this.connecting.get(hostId) !== attempt || this.monitor.phase(hostId) !== 'connecting') return;
    this.connecting.delete(hostId);
    this.monitor.set(hostId, res.connected ? 'online' : 'stopped', 0, res);
    if (this.activeSshHostId !== hostId) return;
    this.elSshHostLed.classList.remove('connecting');

    if (res.needsPassword) {
      this.openSshPasswordModal(hostId);
      return;
    }

    if (!res.connected) {
      this.elSshHostLed.classList.remove('connected');
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'Unknown error' }));
    }
  }

  private async resumeDirectory(hostId: string, channel: string): Promise<void> {
    const request = this.directoryRequest;
    if (this.getActiveSshHost()?.connectionId !== channel) await this.refreshSshHosts();
    if (this.activeSshHostId !== hostId || request !== this.directoryRequest ||
        this.monitor.connection(hostId)?.connectionId !== channel) return;
    const host = this.getActiveSshHost();
    const start = host?.connectionId === channel ? host.defaultPath : undefined;
    await this.loadSshDirectory(this.activeSshDir === '~' ? start || '~' : this.activeSshDir);
  }

  private async loadSshDirectory(dirPath: string): Promise<void> {
    if (!this.activeSshHostId) return;
    const channel = this.monitor.connection(this.activeSshHostId)?.connectionId;
    if (!channel) return;
    const request = ++this.directoryRequest;
    this.elBtnSshRefresh.classList.add('spinning');

    const id = this.activeSshHostId;
    const res = await nativeBridge.sshListDir(channel, dirPath);
    if (request !== this.directoryRequest || channel !== this.monitor.connection(id)?.connectionId) return;
    this.elBtnSshRefresh.classList.remove('spinning');

    if (this.activeSshHostId !== id) return;
    if (!res.ok || !res.path?.startsWith('/') || !Array.isArray(res.entries)) {
      this.clearSshDirectory();
      this.monitor.verify(id);
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'List failed' }));
      return;
    }

    this.activeSshDir = res.path;
    this.sshEntries = res.entries;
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
    const channel = host && this.monitor.connection(host.id)?.connectionId;
    const pins = channel && host.connectionId === channel ? host.pinnedDirs ?? [] : [];
    const isPinnedCur = pins.includes(this.activeSshDir);
    this.elBtnSshPinCur.classList.toggle('pinned', isPinnedCur);
    this.elBtnSshPinCur.title = isPinnedCur ? '取消收藏当前目录' : '收藏当前目录';

    this.elSshPinsRow.innerHTML = '';
    if (!host || pins.length === 0) {
      this.elSshPinsRow.classList.add('hidden');
      return;
    }
    this.elSshPinsRow.classList.remove('hidden');
    const current = () => this.activeSshHostId === host.id && channel === this.monitor.connection(host.id)?.connectionId;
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
      labelBtn.addEventListener('click', () => {
        if (current()) void this.loadSshDirectory(dir);
      });
      chip.appendChild(labelBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ssh-pin-del';
      delBtn.title = '移除收藏';
      delBtn.innerHTML = `<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (current()) void this.togglePinSshDir(dir);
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
    const host = this.getActiveSshHost();
    const channel = host && this.monitor.connection(host.id)?.connectionId;
    if (!host || !channel || !dirPath || host.connectionId !== channel) return;
    const res = await nativeBridge.sshTogglePin(channel, dirPath);
    if (this.getActiveSshHost() !== host || this.monitor.connection(host.id)?.connectionId !== channel) return;
    if (!res.ok || !res.pinnedDirs) {
      this.showToast(this.t('ssh.pinFailed'));
      return;
    }
    host.pinnedDirs = res.pinnedDirs;
    this.renderSshPins();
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
    const channel = this.monitor.connection(this.activeSshHostId)?.connectionId;
    for (const entry of this.sshEntries) {
      const isActiveFile =
        !entry.isDir &&
        activeTab?.remote?.hostId === this.activeSshHostId && !!activeTab.remote.connectionId &&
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
        if (!this.activeSshHostId || channel !== this.monitor.connection(this.activeSshHostId)?.connectionId) return;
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
    const { identity, connectionId } = this.monitor.connection(hostId) ?? {};
    if (!identity || !connectionId) return;

    const existing = this.tabs.find(
      (t) => t.remote?.hostId === hostId && t.remote.identity === identity && t.remote.remotePath === entry.path,
    );
    if (existing) {
      this.selectTab(existing.id);
      if (existing.awaitingRemote) void this.resumeRemote(existing);
      this.renderSshTree();
      return;
    }

    const key = JSON.stringify([connectionId, entry.path]);
    if (this.opening.has(key)) return;
    this.opening.add(key);
    const res = await nativeBridge.sshReadFile(connectionId, entry.path).finally(() => this.opening.delete(key));
    if (hostId !== this.activeSshHostId || this.history?.isOpen || this.closeToken ||
        connectionId !== this.monitor.connection(hostId)?.connectionId) return;
    if (!res.ok || typeof res.content !== 'string') {
      this.monitor.verify(hostId);
      this.showToast(this.t('ssh.connectFail', { err: res.error || 'Read failed' }));
      return;
    }

    if (!this.syncActiveTabContentFromEditor()) return;
    const remoteRef = {
      hostId, identity, connectionId,
      hostAlias,
      remotePath: res.remotePath || entry.path,
      revision: res.revision,
      mtime: res.mtime ?? 0,
    };

    this.openFileTab({ title: res.title || entry.name, filePath: null, content: readBlankParagraphs(res.content), remote: remoteRef });
    this.activateTab();
  }

  private async saveRemoteTab(tab: NoteTab, { content: submitted, editNumber: edit }: SavePoint): Promise<boolean> {
    const remote = tab.remote;
    if (!remote) return false;
    const { hostId, remotePath: path, connectionId } = remote;
    if (!connectionId) {
      this.showToast(this.remoteUnavailable(tab));
      return false;
    }
    const bound = () => tab.remote === remote && this.tabs.includes(tab);
    const same = () => bound() && tab.editNumber === edit && tab.content === submitted &&
      (tab !== this.getActiveTab() || !mathPopoverOpen());
    const content = portableText(submitted, tab.imports);
    let expected = remote.revision;
    if (!expected) {
      // A legacy session has no byte-level baseline. Establish one only if
      // the disk text still matches the original loaded in that session.
      const baseline = await nativeBridge.sshReadFile(connectionId, path);
      if (!bound()) return false;
      if (!baseline.ok || !baseline.revision || typeof baseline.content !== 'string') {
        this.monitor.verify(hostId);
        this.showToast(baseline.error || this.t('backup.changed'));
        return false;
      }
      if (readBlankParagraphs(baseline.content) === tab.savedContent) expected = baseline.revision;
    }
    do {
      const result = await nativeBridge.sshWriteFile({
        hostId: connectionId, path, content, expectedRevision: expected ?? 'unknown',
      });
      if (!bound()) return false;
      if (result.saved) {
        remote.mtime = result.mtime ?? remote.mtime;
        remote.revision = result.revision;
        tab.savedContent = content;
        if (submitted !== content && same()) {
          const patched = this.syncSavedImages(tab, content, new Map());
          if (!patched && tab === this.getActiveTab()) this.reloadKeepingPosition();
        }
        this.clearExternal(tab);
        if (tab.content === content) this.showToast(this.t('ssh.savedRemote', {name: tab.title}));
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
      this.prompting = true;
      try {
        const backup = this.backups.allowed(tab);
        const settings = this.backups.settings;
        const checkSettings = () => {
          if (settings !== this.backups.settings) throw Error(this.t('backup.settingsChanged'));
        };
        const choice = await askExternalChange({
          title: tab.title, host: remote.hostAlias, mtime: result.remoteMtime, dirty: isDirty(tab),
          onSave: true, backup, language: this.language,
        });
        if (!same()) return false;
        if (choice === 'keep') {
          this.dismissed.set(tab, revision);
          return false;
        }
        checkSettings();
        if (choice === 'reload') {
          this.selectTab(tab.id);
          await this.reloadExternal(tab, revision);
          return false;
        }
        if (backup) {
          const original = await nativeBridge.sshReadFile(connectionId, path);
          if (!same()) return false;
          checkSettings();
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
          if (snapshotText(original.content) !== original.content) throw Error(this.t('backup.remoteInline'));
          await this.backups.create(tab, 'beforeOverwrite', original.content);
          checkSettings();
        }
        // Force is scoped to the confirmed bytes. Another update must prompt again.
        expected = revision;
      } catch (error) {
        this.showToast(String(error));
        return false;
      } finally { this.finishPrompt(); }
    } while (same());
    return false;
  }

  private createNewRemoteMarkdown(): void {
    const id = this.activeSshHostId;
    if (!id || this.elSshPathBar.classList.contains('hidden') || this.prompting || this.closeToken || this.organizing || this.history?.isOpen) return;
    const channel = this.monitor.connection(id)?.connectionId;
    if (!channel) return;
    const dir = this.activeSshDir;
    const dialog = document.getElementById('ssh-new-dialog') as HTMLDialogElement;
    const form = dialog.querySelector('form')!;
    const fields = form.querySelector('fieldset')!;
    const input = form.querySelector('input')!;
    const error = document.getElementById('ssh-new-error')!;
    const current = () => {
      if (id === this.activeSshHostId && dir === this.activeSshDir &&
          channel === this.monitor.connection(id)?.connectionId) return true;
      dialog.close();
      this.showToast(this.t('ssh.locationChanged'));
      return false;
    };
    document.getElementById('ssh-new-location')!.textContent = (this.getActiveSshHost()?.alias || id) + ' · ' + dir;
    document.getElementById('ssh-new-cancel')!.onclick = () => dialog.close();
    dialog.oncancel = e => { if (fields.disabled) e.preventDefault(); };
    dialog.onclose = () => {
      this.finishPrompt();
      void this.promptExternal(this.getActiveTab());
    };
    form.onsubmit = async e => {
      e.preventDefault();
      if (!dialog.open || fields.disabled || !current()) return;
      const name = input.value.trim();
      if (!name || name === '.' || name === '..' || /[\/\x00-\x1f\x7f]/.test(name)) {
        error.textContent = this.t('ssh.invalidName');
        input.select();
        return;
      }
      fields.disabled = true;
      error.textContent = '';
      try {
        const res = await nativeBridge.sshCreateFile(channel, dir, name);
        if (!current()) return;
        if (!res.ok || !res.remotePath) {
          this.monitor.verify(id);
          error.textContent = res.error || this.t('ssh.createFailed');
          return;
        }
        await this.loadSshDirectory(dir);
        if (!current()) return;
        await this.openRemoteMarkdownFile({
          name: res.title || name, path: res.remotePath, isDir: false,
        });
        dialog.close();
      } catch (err) {
        error.textContent = String(err);
      } finally {
        fields.disabled = false;
        if (dialog.open) {
          input.focus();
          input.select();
        }
      }
    };
    form.reset();
    error.textContent = '';
    dialog.showModal();
    this.prompting = true;
    input.select();
  }

  private openSshAddModal(): void {
    this.elSshModalTitle.textContent = this.t('ssh.modalAddTitle');
    this.elSshAddForm.classList.remove('hidden');
    this.elSshPwForm.classList.add('hidden');
    this.elSshAddForm.reset();
    this.elSshInPort.value = '22';
    this.elSshInDir.value = '~';
    this.showOverlay(this.elSshModalOverlay);
    this.elSshInAlias.focus();
  }

  private openSshPasswordModal(hostId: string): void {
    const host = this.sshHosts.find((h) => h.id === hostId);
    this.pendingPwHostId = hostId;
    this.elSshModalTitle.textContent = this.t('ssh.modalPwTitle');
    this.elSshPwDesc.textContent = host
      ? `${host.alias} (${host.user ? `${host.user}@` : ''}${host.hostName})`
      : hostId;
    this.elSshPwInput.value = '';
    this.elSshPwSave.checked = true;
    this.elSshAddForm.classList.add('hidden');
    this.elSshPwForm.classList.remove('hidden');
    this.showOverlay(this.elSshModalOverlay);
    this.elSshPwInput.focus();
  }

  private closeSshModal(): void {
    this.pendingPwHostId = null;
    this.hideOverlay(this.elSshModalOverlay);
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
    if (!res.ok || !res.hostId) {
      this.elSshModalTitle.textContent = this.t('ssh.hostSaveFailed');
      return;
    }
    this.closeSshModal();
    if (res.hosts) this.sshHosts = res.hosts;
    this.renderSshHostBar();
    await this.connectToSshHost(res.hostId, password || undefined, Boolean(password));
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
    const online = !!tab.remote.connectionId;
    const enabled = online && this.monitor.watches(tab);
    this.elBtnLiveWatch.classList.toggle('active', enabled);
    this.elBtnLiveWatch.setAttribute('aria-pressed', String(enabled));
    this.elLiveWatchLabel.textContent = online ? this.t(enabled ? 'ssh.liveWatchOn' : 'ssh.liveWatch')
      : this.monitor.phase(tab.remote.hostId) === 'online' ? this.t('ssh.blocked') : this.connectionLabel(tab.remote.hostId);
  }

  private toggleLiveWatch(): void {
    const tab = this.getActiveTab();
    if (!tab?.remote) return;
    const phase = this.monitor.phase(tab.remote.hostId);
    if (phase === 'online' && !tab.remote.connectionId) this.showToast(this.remoteUnavailable(tab));
    else if (phase === 'online') this.monitor.toggle(tab);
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

  private remoteUnavailable(tab: NoteTab): string {
    const remote = tab.remote!;
    return this.monitor.phase(remote.hostId) === 'online' || !remote.identity
      ? this.t('ssh.identityChanged') : this.t('ssh.disconnected', {host: remote.hostAlias});
  }

  private connectionChanged(id: string, phase: ReturnType<RemoteMonitor['phase']>, restored: boolean): void {
    const host = this.sshHosts.find(h => h.id === id);
    const binding = this.monitor.connection(id);
    // Host metadata (including bookmarks) stays tied to the channel that supplied it.
    if (host) host.connected = !!binding;
    let changed = false;
    if (this.activeSshHostId === id) {
      if (binding) {
        changed = !!this.directoryIdentity && this.directoryIdentity !== binding.identity;
        if (this.directoryIdentity !== binding.identity) this.activeSshDir = '~';
        this.directoryIdentity = binding.identity;
      }
      this.clearSshDirectory();
    }
    for (const tab of this.tabs) {
      const remote = tab.remote;
      if (!remote || remote.hostId !== id) continue;
      const safe = binding && remote.identity && remote.identity === binding.identity;
      // Replacing the reference invalidates every outstanding tab callback.
      tab.remote = { ...remote, connectionId: safe ? binding.connectionId : undefined };
      this.backups.connectionChanged(tab);
      this.clearExternal(tab);
      if (binding && !safe) this.external.set(tab, { error: this.t('ssh.identityChanged') });
      if (tab === this.getActiveTab()) {
        this.mdEditor.setRemoteHost(tab.remote.connectionId ?? 'offline');
        if (this.viewMode === 'render') this.mdEditor.refreshImageLocations();
        if (binding && !safe) changed = true;
      }
    }
    this.renderSshHostBar();
    if (this.sshPopoverOpen) this.renderSshHostPopover();
    this.renderTabs();
    if (this.tabs.length) this.updateStatusBar();
    if (phase === 'offline') {
      this.showToast(this.t('ssh.disconnected', { host: host?.alias || id }));
    }
    if (phase !== 'online') return;
    if (changed) this.showToast(this.t('ssh.identityChanged'));
    else if (restored || id === this.activeSshHostId) this.showToast(this.t('ssh.connectOk', { host: host?.alias || id }));
    if (id === this.activeSshHostId && binding?.connectionId) {
      void this.resumeDirectory(id, binding.connectionId);
    }
    void this.resumeHostTabs(id);
  }

  private async resumeHostTabs(id: string): Promise<void> {
    // Load the visible note first. Limit concurrency on the shared SSH socket.
    const current = this.getActiveTab();
    const tabs = this.tabs.filter(t => t.remote?.hostId === id).sort((a, b) => Number(b === current) - Number(a === current));
    for (const tab of tabs) {
      if (this.monitor.phase(id) !== 'online') return;
      if (!this.tabs.includes(tab) || !tab.remote?.connectionId) continue;
      if (tab.awaitingRemote || !tab.remote.revision) await this.resumeRemote(tab);
      else await this.backups.retry(tab).catch(() => {});
    }
  }

  // After a restart the Mac holds a path only. Never allow an empty placeholder
  // to be saved over the server file. Older sessions may still have unsaved edits.
  private async resumeRemote(tab: NoteTab): Promise<void> {
    const remote = tab.remote;
    if (!remote || this.loadingRemote.has(tab) || this.closeToken) return;
    if (!remote.connectionId) {
      if (this.getActiveTab() === tab) this.showToast(this.remoteUnavailable(tab));
      return;
    }
    this.loadingRemote.add(tab);
    try {
      const res = await nativeBridge.sshReadFile(remote.connectionId, remote.remotePath);
      if (this.closeToken || !this.tabs.includes(tab) || tab.remote !== remote || this.monitor.phase(remote.hostId) !== 'online') return;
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
      if (tab === this.getActiveTab() && !mathPopoverOpen()) this.loadActiveTabIntoEditor();
      this.renderChrome();
      this.scheduleSaveSession();
    } finally {
      this.loadingRemote.delete(tab);
      // A verified reconnect may have requested a reload while the old read was in flight.
      if (tab.awaitingRemote && tab.remote !== remote && tab.remote?.connectionId &&
          tab.remote.identity === remote.identity && this.tabs.includes(tab)) void this.resumeRemote(tab);
    }
  }

  private registerFiles(force = false): void {
    if (!isNativeApp()) return;
    const paths = [...new Set(this.tabs.flatMap(t => t.filePath ? [t.filePath] : []))].sort();
    const next = JSON.stringify([paths, this.watchLocalFiles]);
    if (next !== this.watched || (force && this.watchLocalFiles)) {
      this.watched = next;
      void nativeBridge.watchLocalFiles(paths, this.watchLocalFiles);
    }
  }

  private checkLocalFiles(paths?: string[]): void {
    if (!isNativeApp() || !this.watchLocalFiles) return;
    for (const tab of this.tabs) {
      const path = tab.filePath;
      if (!path || tab.remote || (paths && !paths.includes(path)) || this.saving.has(tab) || tab.revision === 'missing') continue;
      if (this.frozen) { this.deferredLocal.add(path); continue; }
      const seq = (this.localChecks.get(tab) ?? 0) + 1;
      this.localChecks.set(tab, seq);
      const revision = tab.revision;
      const read = revision ? nativeBridge.readFileStatus(path) : nativeBridge.readFile(path);
      void read.then(disk => {
        if (seq !== this.localChecks.get(tab) || !this.watchLocalFiles || !this.tabs.includes(tab) ||
            tab.filePath !== path || this.saving.has(tab) || revision !== tab.revision) return;
        if (this.frozen) { this.deferredLocal.add(path); return; }
        if (disk?.revision && ((!revision && 'content' in disk && typeof disk.content === 'string' && tab.savedContent === readBlankParagraphs(disk.content)) || revision === disk.revision)) {
          tab.revision = disk.revision;
          tab.fileIdentity = disk.fileIdentity;
          if (disk.historyIdentity !== tab.historyIdentity) {
            tab.historyIdentity = disk.historyIdentity;
            this.backups.bindLocal(tab, { sameDocument: true });
          }
        }
        this.detectExternal(tab, disk ? { revision: disk.revision, fileIdentity: disk.fileIdentity } : { error: this.t('local.unavailable') });
      });
    }
  }

  private clearExternal(tab: NoteTab): void {
    this.external.delete(tab);
    this.dismissed.delete(tab);
  }

  private detectExternal(tab: NoteTab, status: RemoteStatus & {fileIdentity?: string}): void {
    if (this.frozen || this.saving.has(tab) || tab.awaitingRemote || (this.loadingRemote.has(tab) && tab.remote?.revision)) return;
    const previous = this.external.get(tab);
    if (status.revision && status.revision === (tab.remote?.revision ?? tab.revision)) {
      if (previous) {
        this.clearExternal(tab);
        if (isDirty(tab) && tab.filePath && this.autoSaveFiles && !tab.restorePending) this.scheduleAutoSaveFile(tab);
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
    if (!change || this.closeToken || this.organizing || this.reloading.has(tab) || mathPopoverOpen() ||
        this.mdEditor.pendingImages(tab).length || this.getActiveTab() !== tab || this.prompting || this.history?.isOpen ||
        this.activeOverlay || this.restoring || this.saving.has(tab) ||
        (tab.remote && !tab.remote.connectionId)) return;
    if (!change.revision) {
      if (again && change.error) this.showToast(change.error);
      return;
    }
    if (!again && this.dismissed.get(tab) === change.revision) return;
    const edit = tab.editNumber;
    const text = tab.content;
    const settings = this.backups.settings;
    const automatic = !again && this.autoReload && !isDirty(tab);
    if (!automatic) this.prompting = true;
    try {
      const answer = automatic ? 'reload' : await askExternalChange({
        title: tab.title, host: tab.remote?.hostAlias ?? tab.filePath ?? '', local: !tab.remote,
        mtime: change.mtime, dirty: isDirty(tab), onSave: false, backup: this.backups.allowed(tab), language: this.language,
      });
      if (answer === 'keep' && change === this.external.get(tab)) this.dismissed.set(tab, change.revision);
      if (answer === 'reload' && tab === this.getActiveTab() && text === tab.content && tab.editNumber === edit) {
        if (settings !== this.backups.settings || change !== this.external.get(tab)) throw Error(this.t('backup.changed'));
        await this.reloadExternal(tab, change.revision, automatic);
      }
    } catch (error) {
      this.showToast(String(error));
    } finally {
      if (!automatic) this.finishPrompt();
      if (this.external.get(tab) !== change || (automatic && isDirty(tab))) void this.promptExternal(tab);
    }
  }

  private reloadKeepingPosition(): void {
    const scroll = this.elEditorScroll.scrollTop;
    const pos = this.viewMode === 'source' ? this.elSourceEditor.selectionStart : this.mdEditor.editor.state.selection.from;
    const tab = this.getActiveTab();
    const restored = this.sourceHistories.get(tab)?.text === tab.content;
    this.loadActiveTabIntoEditor();
    if (this.viewMode === 'render') {
      this.mdEditor.editor.commands.setTextSelection(Math.min(pos, this.mdEditor.editor.state.doc.content.size - 1));
    } else if (!restored) this.elSourceEditor.setSelectionRange(pos, pos);
    this.elEditorScroll.scrollTop = tab.scrollTop = scroll;
  }

  private async reloadExternal(tab: NoteTab, expected: string, automatic = false): Promise<void> {
    const remote = tab.remote;
    const path = tab.filePath;
    if (this.reloading.has(tab) || this.restoring || this.history?.isOpen || this.organizing ||
        (remote ? !remote.connectionId : !path)) return;
    const previous = tab.content, edit = tab.editNumber, settings = this.backups.settings;
    const same = () => (!this.closeToken || this.saving.has(tab)) && this.backups.settings === settings && tab === this.getActiveTab() &&
      tab.filePath === path && tab.remote === remote && tab.content === previous && tab.editNumber === edit &&
      !this.restoring && !this.history?.isOpen && !mathPopoverOpen() && !this.mdEditor.pendingImages(tab).length &&
      (!automatic || this.autoReload && !isDirty(tab));
    if (!same()) return;
    const reload = async () => {
      const read = async () => {
        if (!remote) return nativeBridge.readFile(path!);
        const file = await nativeBridge.sshReadFile(remote.connectionId!, remote.remotePath);
        if (!file.ok || typeof file.content !== 'string') {
          this.monitor.verify(remote.hostId);
          throw Error(file.error || this.t('backup.changed'));
        }
        return { ...file, content: file.content };
      };
      const file = await read();
      if (!same()) return;
      if (!file?.revision) throw Error(this.t('local.unavailable'));
      if (file.revision !== expected) {
        this.external.set(tab, { revision: file.revision });
        this.dismissed.delete(tab);
        throw Error(this.t('backup.changed'));
      }
      if (previous !== file.content && this.backups.allowed(tab) && (isDirty(tab) || settings.auto)) {
        if (isDirty(tab) && snapshotText(previous) !== previous) throw Error(this.t(remote ? 'backup.remoteInline' : 'backup.inline'));
        await this.backups.create(tab, 'beforeReload', previous);
        if (!same()) return;
        const fresh = await read();
        if (!same()) return;
        if (fresh?.revision !== expected) {
          this.external.set(tab, fresh?.revision ? { revision: fresh.revision } : { error: this.t('local.unavailable') });
          this.dismissed.delete(tab);
          throw Error(this.t('backup.changed'));
        }
      }
      if (!same() || this.external.get(tab)?.revision !== expected) return;
      this.backups.status(tab).firstEdit = true;
      this.backups.status(tab).changed = false;
      this.backups.stop(tab);
      window.clearTimeout(this.fileTimers.get(tab));
      tab.content = tab.savedContent = readBlankParagraphs(file.content);
      tab.imports = undefined;
      tab.imageSourceDirectory = undefined;
      tab.imageOrigins = undefined;
      if (remote) {
        remote.mtime = 'mtime' in file ? file.mtime ?? 0 : 0;
        remote.revision = expected;
      } else {
        tab.revision = expected;
        tab.fileIdentity = 'fileIdentity' in file ? file.fileIdentity : undefined;
        tab.historyIdentity = 'historyIdentity' in file ? file.historyIdentity : undefined;
        this.backups.bindLocal(tab, { sameDocument: true });
      }
      tab.restorePending = false;
      this.clearExternal(tab);
      this.sourceHistories.delete(tab);
      this.mdEditor.forgetTab(tab);
      this.reloadKeepingPosition();
      this.renderChrome();
      this.scheduleSaveSession();
      this.showToast(this.t('file.reloaded'));
    };
    const task = reload();
    this.reloading.set(tab, {task, fileIdentity: this.external.get(tab)?.fileIdentity});
    try { await task; } finally { this.reloading.delete(tab); }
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

  private updateFeedback(message: string, failed = false): void {
    // The editor's toast sits behind the settings overlay.
    if (this.elSettingsOverlay.open && this.activeSettingsTab === 'about') {
      this.elUpdateCheckStatus.textContent = message;
      this.elUpdateCheckStatus.classList.toggle('failed', failed);
    } else this.showToast(message);
  }

  private updateLabel(element: HTMLElement, key: string): void {
    // A language change in another window must preserve the current action.
    element.dataset.i18n = key;
    element.textContent = this.t(key);
  }

  private async checkForUpdates(manual: boolean): Promise<void> {
    if (this.pendingUpdate || this.closeToken || (!manual && this.elBtnCheckUpdates.disabled)) return;
    const request = ++this.updateRequest;
    if (manual) {
      this.elUpdateCheckStatus.textContent = '';
      this.elBtnCheckUpdates.disabled = true;
      this.updateLabel(this.elBtnCheckUpdates, 'about.checking');
      if (!this.elSettingsOverlay.open) this.showToast(this.t('about.checking'));
    }
    const res = await nativeBridge.checkUpdates(!manual);
    if (request !== this.updateRequest) return;
    if (manual) {
      this.elBtnCheckUpdates.disabled = false;
      this.updateLabel(this.elBtnCheckUpdates, 'about.checkUpdate');
      if (this.elToastText.textContent === this.t('about.checking')) this.elToast.classList.add('hidden');
    }
    if (this.closeToken) return;

    if (!res.ok) {
      if (manual) {
        this.updateFeedback(this.t('update.checkFailed', { err: res.error || 'Network error' }), true);
      }
      return;
    }

    if (res.hasUpdate && res.latestVersion) {
      this.openUpdateModal(res);
    } else if (manual) {
      this.updateFeedback(this.t('update.upToDate', { v: res.currentVersion || appVersion }));
    }
  }

  private openUpdateModal(info: UpdateCheckResult): void {
    this.pendingUpdate = info;
    this.closeSettings();
    this.elUpdateCurVer.textContent = `v${info.currentVersion || appVersion}`;
    this.elUpdateNewVer.textContent = `v${info.latestVersion || ''}`;
    this.elUpdateNotes.textContent = (info.notes || '').trim() || this.t('update.noNotes');
    this.setUpdateStatus();
    this.updateLabel(this.elBtnUpdateInstall, info.canAutoInstall ? 'update.install' : 'update.openPage');
    this.showOverlay(this.elUpdateModalOverlay);
    this.elBtnUpdateLater.focus();
  }

  private closeUpdateModal(restarting = false): void {
    if (!this.pendingUpdate) return;
    if (this.updateDownloading) {
      void nativeBridge.cancelUpdate().catch(error => this.updateFeedback(this.t('update.installFailed', { err: String(error) }), true));
      this.updateDownloading = false;
    }
    this.pendingUpdate = null;
    this.hideOverlay(this.elUpdateModalOverlay);
    if (!restarting) void this.promptExternal(this.getActiveTab());
  }

  private setUpdateStatus(message = '', failed = false): void {
    this.updateLabel(this.elBtnUpdateLater, this.updateDownloading ? 'update.cancel' : 'update.later');
    this.elBtnUpdateInstall.disabled = this.updateDownloading;
    this.elUpdateProgressBar.parentElement!.classList.toggle('hidden', !this.updateDownloading);
    this.elUpdateProgressText.classList.toggle('failed', failed);
    if (!message && !this.pendingUpdate?.canAutoInstall) {
      this.updateLabel(this.elUpdateProgressText, this.pendingUpdate?.manualReason === 'location' ? 'update.location' : 'update.manual');
    } else {
      delete this.elUpdateProgressText.dataset.i18n;
      this.elUpdateProgressText.textContent = message;
    }
    this.elUpdateProgressWrap.classList.toggle('hidden', !this.elUpdateProgressText.textContent);
  }

  private handleUpdateProgress(ratio: number): void {
    if (!this.updateDownloading || !Number.isFinite(ratio)) return;
    const pct = Math.min(100, Math.max(0, Math.floor(ratio * 100)));
    this.elUpdateProgressBar.style.width = `${pct}%`;
    this.elUpdateProgressText.textContent =
      pct >= 100 ? this.t('update.verifying') : this.t('update.downloading', { pct });
  }

  private async startInstallUpdate(): Promise<void> {
    const info = this.pendingUpdate;
    if (!info || this.elBtnUpdateInstall.disabled || this.closeToken) return;

    this.updateDownloading = !!info.canAutoInstall;
    this.elUpdateProgressBar.style.width = '0%';
    if (this.updateDownloading) this.setUpdateStatus(this.t('update.downloading', { pct: 0 }));
    else this.elBtnUpdateInstall.disabled = true;

    const res = await nativeBridge.installUpdate({
      version: info.latestVersion,
      downloadUrl: info.downloadUrl ?? info.htmlUrl ?? '',
      sha256: info.canAutoInstall ? info.sha256 : undefined,
      htmlUrl: info.htmlUrl,
    });

    if (this.pendingUpdate !== info) return;
    this.updateDownloading = false;
    if (res.cancelled || res.restarting || res.openedBrowser) {
      this.closeUpdateModal(res.restarting);
    } else {
      this.setUpdateStatus(this.t('update.installFailed', { err: res.error || 'Unknown error' }), true);
    }
  }

  private finishPrompt(): void {
    this.prompting = false;
    this.resumeFileOpens();
  }

  private resumeFileOpens(): void {
    if (this.deferredOpens.length) queueMicrotask(() => {
      if (this.deferredOpens.length) window.__sevenNoteCommand?.({ type: 'openFiles', payload: this.deferredOpens.splice(0) });
    });
  }

  private bindNativeCommands(): void {
    window.__sevenNoteCommand = (cmd: NativeCommand) => {
      if (cmd.type === 'updateRestartCancelled') {
        this.updateFeedback(this.t('update.cancelled'));
        return;
      }
      if (cmd.type === 'localFilesChanged') {
        if (Array.isArray(cmd.payload)) this.checkLocalFiles(cmd.payload);
        return;
      }
      if (cmd.type === 'openFiles' && Array.isArray(cmd.payload) &&
          (this.frozen || this.prompting || this.closeToken || this.organizing)) {
        this.deferredOpens.push(...cmd.payload);
        return;
      }
      // Shared preference changes are safe to apply even while the UI is frozen.
      if (this.frozen && cmd.type !== 'syncPreferences') return;
      if ((this.prompting || this.closeToken || this.organizing) && !['flushSession', 'syncPreferences'].includes(cmd.type)) return;
      const overlay = this.activeOverlay;
      if (overlay && !['flushSession', 'syncPreferences', 'updateProgress', 'checkUpdates', 'undo', 'redo'].includes(cmd.type)) {
        if (cmd.type === 'openFiles') {
          // Finder requests must survive the modal, unlike editor shortcuts.
          overlay.addEventListener('close', () => window.__sevenNoteCommand?.(cmd), {once:true});
        }
        return;
      }
      if (this.history?.isOpen) {
        if (cmd.type === 'undo' || cmd.type === 'redo') {
          if (document.activeElement?.matches('#version-prompt input, #version-prompt textarea')) document.execCommand(cmd.type);
          return;
        }
        if (cmd.type === 'openFiles') this.history.close();
        if (this.history?.isOpen && !['flushSession', 'syncPreferences'].includes(cmd.type)) return;
      }
      switch (cmd.type) {
        case 'organizeImages':
          void this.organizeImages();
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
          void this.exportActiveTab('pdf');
          break;
        case 'exportDocx':
          void this.exportActiveTab('docx');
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
            if (typeof p.autoReload === 'boolean') this.autoReload = p.autoReload;
            if (typeof p.watchLocalFiles === 'boolean') {
              this.watchLocalFiles = p.watchLocalFiles;
              this.registerFiles();
              this.checkLocalFiles();
            }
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
        case 'toggleTaskList':
          this.editSelection(cmd.type);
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
