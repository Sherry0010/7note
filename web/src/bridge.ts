import { version as appVersion } from '../package.json';
import type { AppSettingsInfo, DocxExportOptions, NativeCommand, PersistedSession, SSHDirEntry, SSHHostInfo, UpdateCheckResult } from './types';

export interface RemoteStatus {
  revision?: string;
  mtime?: number;
  missing?: boolean;
  error?: string;
}

interface WebKitBridge {
  messageHandlers?: {
    sevenNote?: {
      postMessage: (message: unknown) => void;
    };
  };
}

declare global {
  interface Window {
    webkit?: WebKitBridge;
    __sevenNoteReceive?: (callbackId: string, result: unknown, error?: string) => void;
    __sevenNoteCommand?: (cmd: NativeCommand) => void;
  }
}

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let seq = 0;

window.__sevenNoteReceive = (callbackId: string, result: unknown, error?: string) => {
  const entry = pending.get(callbackId);
  if (!entry) return;
  pending.delete(callbackId);
  if (error) {
    entry.reject(new Error(error));
  } else {
    entry.resolve(result);
  }
};

export function isNativeApp(): boolean {
  return Boolean(window.webkit?.messageHandlers?.sevenNote);
}

function invoke<T = unknown>(action: string, payload?: unknown): Promise<T> {
  if (!isNativeApp()) {
    return Promise.resolve(undefined as T);
  }
  const id = `cb_${++seq}_${Date.now()}`;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    window.webkit!.messageHandlers!.sevenNote!.postMessage({ id, action, payload });
  });
}

const LOCAL_STORAGE_KEY = '7note_session_v1';

export const nativeBridge = {
  versions<T>(request: Record<string, unknown>): Promise<T> {
    if (!isNativeApp()) return Promise.reject(new Error('版本历史仅在 macOS 客户端可用'));
    return invoke<T>('versions', request);
  },

  closePrepared(token: string, success: boolean): void {
    void invoke('closePrepared', { token, success });
  },

  async loadSession(): Promise<PersistedSession | null> {
    if (isNativeApp()) {
      const res = await invoke<PersistedSession | null>('loadSession');
      return res ?? null;
    }
    try {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as PersistedSession) : null;
    } catch {
      return null;
    }
  },

  async saveSession(session: PersistedSession): Promise<boolean> {
    if (isNativeApp()) {
      return await invoke<boolean>('saveSession', session);
    }
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(session));
      return true;
    } catch {
      return false;
    }
  },

  async openFileDialog(): Promise<Array<{ filePath: string; title: string; content: string }>> {
    if (isNativeApp()) {
      const files = await invoke<Array<{ filePath: string; title: string; content: string }>>('openFileDialog');
      return files ?? [];
    }
    return [];
  },

  async readFile(filePath: string): Promise<{ filePath: string; title: string; content: string } | null> {
    if (!isNativeApp()) return null;
    return (await invoke<{ filePath: string; title: string; content: string } | null>('readFile', { filePath })) ?? null;
  },

  async saveFile(params: {
    filePath: string | null;
    suggestedName: string;
    content: string;
    forceSaveAs?: boolean;
  }): Promise<{ saved: boolean; filePath?: string; title?: string; content?: string }> {
    if (isNativeApp()) {
      const res = await invoke<{ saved: boolean; filePath?: string; title?: string; content?: string }>('saveFile', params);
      return res ?? { saved: false };
    }
    return {
      saved: true,
      filePath: params.filePath ?? `/${params.suggestedName}`,
      title: params.suggestedName,
      content: params.content,
    };
  },

  async confirmCloseUnsaved(title: string, backup: boolean): Promise<'save' | 'discard' | 'cancel'> {
    if (isNativeApp()) {
      const res = await invoke<'save' | 'discard' | 'cancel'>('confirmCloseUnsaved', { title, backup });
      return res ?? 'cancel';
    }
    return window.confirm(`「${title}」有未保存的修改，确定放弃修改并关闭吗？`) ? 'discard' : 'cancel';
  },

  startWindowDrag(): void {
    if (isNativeApp()) {
      void invoke('startWindowDrag');
    }
  },

  toggleWindowZoom(): void {
    if (isNativeApp()) {
      void invoke('toggleWindowZoom');
    }
  },

  setNativeTheme(params: { theme: string; appearance: 'light' | 'dark'; chromeHex: string }): void {
    if (isNativeApp()) {
      void invoke('setTheme', params);
    }
  },

  openExternalUrl(url: string): void {
    if (isNativeApp()) {
      void invoke('openExternalUrl', { url });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  },

  async exportPdf(params: {
    html: string;
    suggestedName: string;
    filePath: string | null;
    accentColor: string;
  }): Promise<{ exported: boolean; filePath?: string; title?: string; error?: string }> {
    if (isNativeApp()) {
      const res = await invoke<{ exported: boolean; filePath?: string; title?: string; error?: string }>('exportPdf', params);
      return res ?? { exported: false };
    }
    window.print();
    return { exported: true };
  },

  async exportDocx(params: {
    docJSON: Record<string, unknown>;
    suggestedName: string;
    filePath: string | null;
    remoteHostId?: string | null;
    options: DocxExportOptions;
  }): Promise<{ exported: boolean; filePath?: string; title?: string; error?: string }> {
    if (isNativeApp()) {
      const res = await invoke<{ exported: boolean; filePath?: string; title?: string; error?: string }>('exportDocx', params);
      return res ?? { exported: false };
    }
    return { exported: false, error: '仅在 macOS 客户端中支持导出 Word' };
  },

  revealInFinder(filePath: string): void {
    if (isNativeApp()) {
      void invoke('revealInFinder', { filePath });
    }
  },

  openFolder(path: string): void {
    if (isNativeApp() && path) {
      void invoke('openFolder', { path });
    }
  },

  async getAppSettings(): Promise<AppSettingsInfo> {
    if (isNativeApp()) {
      const res = await invoke<AppSettingsInfo>('getAppSettings');
      if (res) return res;
    }
    return {
      notesDir: '~/Desktop/Master/Project/7note/notes',
      pdfDir: '~/Desktop/Master/Project/7note/pdf',
      docxDir: '~/Desktop/Master/Project/7note/word',
      isDefaultMarkdownApp: true,
      defaultAppName: '7note',
      appVersion,
    };
  },

  detachTab(tab: {
    restorePending?: boolean;
    awaitingRemote?: boolean;
    id: string;
    title: string;
    filePath: string | null;
    content: string;
    savedContent: string;
    isDraft: boolean;
    remote?: { hostId: string; hostAlias: string; remotePath: string; mtime: number } | null;
  }): void {
    if (isNativeApp()) {
      void invoke('detachTab', { tab });
    }
  },

  newWindow(): void {
    if (isNativeApp()) {
      void invoke('newWindow');
    }
  },

  closeWindow(): void {
    if (isNativeApp()) {
      void invoke('closeWindow');
    }
  },

  async getWindowCount(): Promise<number> {
    if (!isNativeApp()) return 1;
    const count = await invoke<number>('getWindowCount');
    return typeof count === 'number' ? count : 1;
  },

  broadcastPrefs(prefs: Record<string, unknown>): void {
    if (isNativeApp()) {
      void invoke('broadcastPrefs', prefs);
    }
  },

  async chooseNotesDir(): Promise<string | null> {
    if (!isNativeApp()) return null;
    const res = await invoke<{ path?: string | null }>('chooseNotesDir');
    return res?.path ?? null;
  },

  async choosePdfDir(): Promise<string | null> {
    if (!isNativeApp()) return null;
    const res = await invoke<{ path?: string | null }>('choosePdfDir');
    return res?.path ?? null;
  },

  async chooseDocxDir(): Promise<string | null> {
    if (!isNativeApp()) return null;
    const res = await invoke<{ path?: string | null }>('chooseDocxDir');
    return res?.path ?? null;
  },

  async setDefaultMarkdownApp(): Promise<(AppSettingsInfo & { ok?: boolean; error?: string }) | null> {
    if (!isNativeApp()) return null;
    return (await invoke<AppSettingsInfo & { ok?: boolean; error?: string }>('setDefaultMarkdownApp')) ?? null;
  },

  // Remote SSH methods
  async sshListHosts(): Promise<SSHHostInfo[]> {
    if (!isNativeApp()) return [];
    return (await invoke<SSHHostInfo[]>('sshListHosts')) ?? [];
  },

  async sshSaveHost(host: {
    id?: string;
    alias: string;
    hostName: string;
    user: string;
    port: number;
    identityFile?: string;
    proxyJump?: string;
    defaultPath?: string;
    password?: string;
  }): Promise<{ ok: boolean; hostId?: string; hosts?: SSHHostInfo[] }> {
    if (!isNativeApp()) return { ok: false };
    return (await invoke<{ ok: boolean; hostId?: string; hosts?: SSHHostInfo[] }>('sshSaveHost', host)) ?? { ok: false };
  },

  async sshRemoveHost(hostId: string): Promise<{ ok: boolean; hosts?: SSHHostInfo[] }> {
    if (!isNativeApp()) return { ok: false };
    return (await invoke<{ ok: boolean; hosts?: SSHHostInfo[] }>('sshRemoveHost', { hostId })) ?? { ok: false };
  },

  async sshTogglePin(hostId: string, dirPath: string): Promise<{ ok: boolean; pinnedDirs?: string[] }> {
    if (!isNativeApp()) return { ok: false };
    return (await invoke<{ ok: boolean; pinnedDirs?: string[] }>('sshTogglePin', { hostId, dirPath })) ?? { ok: false };
  },

  async sshConnect(params: {
    hostId: string;
    password?: string;
    saveToKeychain?: boolean;
    automatic?: boolean;
  }): Promise<{ connected: boolean; homeDir?: string; manualDisconnect?: boolean; needsPassword?: boolean; error?: string }> {
    if (!isNativeApp()) return { connected: false, error: '仅支持 macOS 原生客户端' };
    return (
      (await invoke<{ connected: boolean; homeDir?: string; manualDisconnect?: boolean; needsPassword?: boolean; error?: string }>('sshConnect', params)) ?? {
        connected: false,
      }
    );
  },

  async sshDisconnect(hostId: string): Promise<void> {
    if (isNativeApp()) {
      await invoke('sshDisconnect', { hostId });
    }
  },

  async sshListDir(hostId: string, path: string): Promise<{ ok: boolean; path?: string; entries?: SSHDirEntry[]; error?: string }> {
    if (!isNativeApp()) return { ok: false };
    return (
      (await invoke<{ ok: boolean; path?: string; entries?: SSHDirEntry[]; error?: string }>('sshListDir', { hostId, path })) ?? {
        ok: false,
      }
    );
  },

  sshHealth(hostId: string) {
    return invoke<{ connected: boolean; manualDisconnect?: boolean }>('sshHealth', { hostId });
  },

  sshCheckFiles(hostId: string, paths: string[], images: string[]) {
    return invoke<{
      ok: boolean; disconnected?: boolean; error?: string;
      files: Record<string, RemoteStatus>; images: Record<string, RemoteStatus>;
    }>('sshCheckFiles', { hostId, paths, images });
  },

  async sshReadFile(hostId: string, path: string): Promise<{ ok: boolean; content?: string; revision?: string; mtime?: number; title?: string; remotePath?: string; error?: string }> {
    if (!isNativeApp()) return { ok: false };
    return (
      (await invoke<{ ok: boolean; content?: string; revision?: string; mtime?: number; title?: string; remotePath?: string; error?: string }>('sshReadFile', {
        hostId,
        path,
      })) ?? { ok: false }
    );
  },

  async sshStatFile(hostId: string, path: string): Promise<{ ok: boolean; mtime?: number; disconnected?: boolean }> {
    if (!isNativeApp()) return { ok: false };
    return (await invoke<{ ok: boolean; mtime?: number; disconnected?: boolean }>('sshStatFile', { hostId, path })) ?? { ok: false };
  },

  async sshWriteFile(params: {
    hostId: string;
    path: string;
    content: string;
    expectedMtime?: number;
    expectedRevision?: string;
    force?: boolean;
  }): Promise<{ saved: boolean; mtime?: number; revision?: string; missing?: boolean; conflict?: boolean; remoteMtime?: number; error?: string }> {
    if (!isNativeApp()) return { saved: false };
    return (
      (await invoke<{ saved: boolean; mtime?: number; revision?: string; missing?: boolean; conflict?: boolean; remoteMtime?: number; error?: string }>('sshWriteFile', params)) ?? {
        saved: false,
      }
    );
  },

  async sshCreateFile(hostId: string, dirPath: string, fileName: string): Promise<{ ok: boolean; remotePath?: string; title?: string; mtime?: number; error?: string }> {
    if (!isNativeApp()) return { ok: false };
    return (
      (await invoke<{ ok: boolean; remotePath?: string; title?: string; mtime?: number; error?: string }>('sshCreateFile', {
        hostId,
        dirPath,
        fileName,
      })) ?? { ok: false }
    );
  },

  async checkUpdates(automatic = false): Promise<UpdateCheckResult> {
    if (!isNativeApp()) return { ok: true, hasUpdate: false, currentVersion: appVersion, latestVersion: appVersion };
    return (await invoke<UpdateCheckResult>('checkUpdates', { automatic })) ?? { ok: false, error: 'Network error' };
  },

  async installUpdate(params: {
    downloadUrl: string;
    sha256?: string;
    htmlUrl?: string;
  }): Promise<{ ok: boolean; restarting?: boolean; openedBrowser?: boolean; error?: string }> {
    if (!isNativeApp()) return { ok: false };
    return (await invoke<{ ok: boolean; restarting?: boolean; openedBrowser?: boolean; error?: string }>('installUpdate', params)) ?? { ok: false };
  },

  async cancelUpdate(): Promise<void> {
    if (isNativeApp()) {
      await invoke('cancelUpdate');
    }
  },

  notifyReady(): void {
    if (isNativeApp()) {
      void invoke('ready');
    }
  },
};
