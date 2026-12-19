export type ThemeId =
  | 'editorial-light'
  | 'light'
  | 'sage-light'
  | 'editorial-dark'
  | 'dark'
  | 'nord-dark';

export type ThemeAppearance = 'light' | 'dark';
export type EditorViewMode = 'render' | 'source';
export type EditorFontSize = 'compact' | 'standard' | 'large';
export type EditorWidth = 'narrow' | 'standard' | 'wide';
export type AppLanguage = 'zh' | 'en';

export interface Connection {
  identity?: string;
  connectionId?: string;
}

export interface RemoteFileRef extends Connection {
  hostId: string;
  hostAlias: string;
  remotePath: string;
  mtime: number;
  revision?: string;
}

export interface SSHHostInfo extends Connection {
  id: string;
  alias: string;
  hostName: string;
  user: string;
  port: number;
  identityFile: string;
  proxyJump: string;
  defaultPath: string;
  pinnedDirs: string[];
  source: 'ssh_config' | 'custom';
  hasKeychainPassword: boolean;
  connected: boolean;
}

export interface SSHDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  mtime: number;
}

export interface LocalFile {
  filePath: string;
  title: string;
  content: string;
  revision?: string;
  fileIdentity?: string;
}

export interface NoteTab {
  revision?: string;
  fileIdentity?: string;
  // Only newly imported clipboard/drop URLs are eligible for extraction.
  imports?: string[];
  imageSourceDirectory?: string;
  imageOrigins?: Record<string, string>;
  editNumber?: number;
  restorePending?: boolean;
  id: string;
  title: string;
  filePath: string | null;
  remote?: RemoteFileRef | null;
  awaitingRemote?: boolean;
  content: string;
  savedContent: string;
  isDraft: boolean;
  scrollTop: number;
}

export interface OutlineItem {
  id: string;
  level: number;
  text: string;
  pos: number;
}

export interface PersistedSession {
  ssh?: import('./sshSettings').SSHSettings;
  backup?: import('./versions').BackupSettings;
  windowId?: string;
  windowCount?: number;
  freshWindow?: boolean;
  activeTabId: string | null;
  sidebarOpen: boolean;
  formatBarOpen?: boolean;
  immersiveMode?: boolean;
  outlineCollapsed?: boolean;
  filesCollapsed?: boolean;
  theme: ThemeId;
  fontSize?: EditorFontSize;
  editorWidth?: EditorWidth;
  autoSaveFiles?: boolean;
  autoReload?: boolean;
  watchLocalFiles?: boolean;
  docxFirstLineIndent?: boolean;
  docxStripColors?: boolean;
  language?: AppLanguage;
  tabs?: Array<{
    revision?: string;
    fileIdentity?: string;
    reopenFromDisk?: boolean;
    imports?: string[];
    imageSourceDirectory?: string;
    imageOrigins?: Record<string, string>;
    restorePending?: boolean;
    id: string;
    awaitingRemote?: boolean;
    scrollTop?: number;
    title: string;
    filePath: string | null;
    remote?: RemoteFileRef | null;
    content: string;
    savedContent: string;
    isDraft: boolean;
  }>;
}

export interface AppSettingsInfo {
  notesDir: string;
  pdfDir: string;
  docxDir: string;
  isDefaultMarkdownApp: boolean;
  defaultAppName: string;
  appVersion: string;
}

export interface FormattingState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  textColor: string | null;
  highlight: string | null;
}

export interface CopiedFormat {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  code: boolean;
  textColor: string | null;
  highlight: string | null;
  blockType: 'heading' | 'paragraph';
  headingLevel: 1 | 2 | 3 | 4 | 5 | 6 | null;
}

export interface DocxExportOptions {
  firstLineIndent: boolean;
  stripColors: boolean;
}

export interface UpdateCheckResult {
  ok: boolean;
  hasUpdate?: boolean;
  currentVersion?: string;
  latestVersion?: string;
  notes?: string;
  downloadUrl?: string;
  htmlUrl?: string;
  sha256?: string;
  canAutoInstall?: boolean;
  manualReason?: 'location';
  error?: string;
}

export interface NativeCommand {
  type:
    | 'showVersionHistory'
    | 'quickBackup'
    | 'organizeImages'
    | 'localFilesChanged'
    | 'newTab'
    | 'closeTab'
    | 'save'
    | 'saveAs'
    | 'exportPdf'
    | 'exportDocx'
    | 'openFile'
    | 'openFiles'
    | 'openSettings'
    | 'checkUpdates'
    | 'updateProgress'
    | 'updateRestartCancelled'
    | 'toggleSidebar'
    | 'toggleFormatBar'
    | 'toggleImmersive'
    | 'toggleMode'
    | 'toggleTheme'
    | 'setTheme'
    | 'syncPreferences'
    | 'toggleFind'
    | 'insertTable'
    | 'toggleTaskList'
    | 'undo'
    | 'redo'
    | 'flushSession'
    | 'selectTabIndex';
  payload?: unknown;
}
