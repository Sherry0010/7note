import { isNativeApp, nativeBridge } from './bridge';
import { readBlankParagraphs } from './blankParagraphs';
import type { NoteTab } from './types';

export interface Version {
  id: string;
  createdAt: number;
  kind: 'manual' | 'auto' | 'initial' | 'beforeRestore' | 'restore' | 'beforeOverwrite' | 'beforeReload';
  name: string;
  note: string;
  bytes: number;
}

export interface VersionDocument {
  key: string;
  title: string;
  createdAt: number;
}

export const backupDefaults = {
  auto: true, minutes: 5, initial: true, onSave: false, onClose: true, drafts: true, remote: true,
  backupPath: '~/Desktop/CODEX/7note/backup',
  days: 30, count: 100, mb: 2048,
};
export type BackupSettings = typeof backupDefaults;

export function documentKey(tab: NoteTab): string {
  if (tab.remote) return 'ssh:' + encodeURIComponent(tab.remote.hostId) + ':' + tab.remote.remotePath;
  return tab.filePath ? 'local:' + tab.filePath : 'draft:' + tab.id;
}

// Keep Markdown paths intact. Clipboard images contain their pixels in the URL.
export function snapshotText(markdown: string): string {
  return markdown.replace(/data:image\/[\w.+-]+(?:;[\w.+-]+=[^;,\s]+)*(?:;base64)?,[^\s"'<>)\]]*/gi,
    'about:blank#image-not-backed-up');
}

interface TabBackup {
  timer?: number;
  since?: number;
  changed: boolean;
  firstEdit: boolean;
  last?: Version;
  error?: string;
  initialRetry?: string;
  autoRetry?: string;
  protectedText?: string;
}

export class VersionBackups {
  settings = { ...backupDefaults };
  private readonly states = new WeakMap<NoteTab, TabBackup>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly notify: (tab: NoteTab, error?: string) => void) {}

  status(tab: NoteTab): TabBackup {
    let state = this.states.get(tab);
    if (!state) {
      state = { changed: false, firstEdit: true };
      this.states.set(tab, state);
    }
    return state;
  }

  allowed(tab: NoteTab): boolean {
    return isNativeApp() && (!tab.remote || this.settings.remote);
  }

  private automatic(tab: NoteTab): boolean {
    return this.allowed(tab) && this.settings.auto && (!tab.isDraft || this.settings.drafts);
  }

  protected(tab: NoteTab): boolean {
    return this.status(tab).protectedText === tab.content && snapshotText(tab.content) === tab.content;
  }

  onClose(tab: NoteTab): boolean {
    return this.settings.onClose && this.automatic(tab);
  }

  configure(settings: Partial<BackupSettings>, tabs: NoteTab[]): void {
    const oldPath = this.settings.backupPath;
    this.settings = { ...backupDefaults, ...settings };
    for (const tab of tabs) {
      this.stop(tab);
      if (tab.remote && oldPath !== this.settings.backupPath) {
        const state = this.status(tab);
        delete state.last;
        delete state.protectedText;
        state.changed ||= !tab.awaitingRemote && (tab.content !== tab.savedContent || !!tab.restorePending);
      }
      this.schedule(tab);
    }
  }

  private request<T>(request: Record<string, unknown>): Promise<T> {
    const remote = typeof request.key === 'string' && request.key.startsWith('ssh:');
    const task = nativeBridge.versions<T>(remote ? { ...request, backupPath: this.settings.backupPath } : request);
    if (request.op !== 'create' && request.op !== 'associate') return task;
    this.pending.add(task);
    const done = () => this.pending.delete(task);
    void task.then(done, done);
    return task;
  }

  async list(key: string): Promise<Version[]> {
    return (await this.request<{versions: Version[]}>({ op: 'list', key })).versions;
  }

  async migrate(hostId: string): Promise<number> {
    const key = 'ssh:' + encodeURIComponent(hostId) + ':';
    return (await this.request<{migrated: number}>({ op: 'migrate', key })).migrated;
  }

  async documents(key: string): Promise<VersionDocument[]> {
    return (await this.request<{documents: VersionDocument[]}>({ op: 'documents', key })).documents;
  }

  async read(key: string, id: string): Promise<string> {
    const { content } = await this.request<{content: string}>({ op: 'read', key, id });
    return readBlankParagraphs(content);
  }

  async create(tab: NoteTab, kind: Version['kind'], text = tab.content, name = '', note = ''): Promise<Version> {
    if (!this.allowed(tab) || tab.awaitingRemote) throw new Error('文档尚未载入或备份未启用');
    const key = documentKey(tab);
    const state = this.status(tab);
    const { days, count, mb, backupPath } = this.settings;
    try {
      const { version } = await this.request<{version: Version}>({
        op: 'create', key, title: tab.title, kind, name, note,
        content: snapshotText(text), limits: { days, count, mb },
      });
      if (key === documentKey(tab) && (!tab.remote || backupPath === this.settings.backupPath)) {
        state.last = version;
        if (kind === 'initial') delete state.initialRetry;
        if (kind === 'auto') delete state.autoRetry;
        if (state.initialRetry === undefined && state.autoRetry === undefined) state.error = undefined;
        // Only acknowledge the revision sent, never newer edits made during I/O.
        if (tab.content === text && kind !== 'initial' && kind !== 'beforeOverwrite') {
          if (tab.remote) state.protectedText = text;
          state.changed = false;
          delete state.since;
          this.stop(tab);
        }
        this.notify(tab);
      }
      return version;
    } catch (err) {
      if (tab.remote && documentKey(tab) === key) {
        if (kind === 'initial') state.initialRetry = text;
        if (kind === 'auto') state.autoRetry = text;
      }
      state.error = String(err);
      this.notify(tab, state.error);
      throw err;
    }
  }

  edited(tab: NoteTab, previous?: string): void {
    const state = this.status(tab);
    if (state.firstEdit && previous !== undefined && !tab.isDraft && this.settings.initial && this.automatic(tab)) {
      void this.create(tab, 'initial', previous).catch(() => {});
    }
    state.firstEdit = false;
    if (!state.changed) delete state.since;
    state.changed = true;
    this.schedule(tab);
  }

  // One fixed deadline per changed document. Continued typing never postpones it.
  private schedule(tab: NoteTab): void {
    const state = this.status(tab);
    if (!state.changed || state.timer !== undefined || !this.automatic(tab)) return;
    // Reconfiguring a different option or reconnecting must not reset the
    // deadline for an already edited background tab.
    const now = Date.now();
    state.since ??= now;
    const delay = Math.max(0, this.settings.minutes * 60_000 - (now - state.since));
    state.timer = window.setTimeout(() => {
      state.timer = undefined;
      delete state.since;
      if (!state.changed || !this.automatic(tab)) return;
      void this.create(tab, 'auto').catch(() => this.schedule(tab));
    }, delay);
  }

  stop(tab: NoteTab): void {
    const state = this.status(tab);
    window.clearTimeout(state.timer);
    state.timer = undefined;
  }

  async saved(tab: NoteTab, oldKey: string, saveAs: boolean, explicit: boolean): Promise<void> {
    if (!isNativeApp()) return;
    const key = documentKey(tab);
    if (key !== oldKey) {
      if (oldKey.startsWith('draft:') || (!saveAs && oldKey.startsWith('local:'))) {
        await this.request({ op: 'associate', key: oldKey, newKey: key, title: tab.title });
      } else {
        this.stop(tab);
        this.states.delete(tab);
      }
      this.edited(tab);
    }
    if (explicit && this.settings.onSave && this.automatic(tab)) {
      await this.create(tab, 'auto', tab.savedContent);
    }
  }

  async retry(tab: NoteTab): Promise<void> {
    if (!tab.remote || tab.awaitingRemote || !this.automatic(tab)) return;
    const state = this.status(tab);
    if (state.initialRetry !== undefined) await this.create(tab, 'initial', state.initialRetry);
    if (state.autoRetry !== undefined) await this.create(tab, 'auto', state.autoRetry);
  }

  async replacing(tab: NoteTab): Promise<void> {
    if (this.automatic(tab)) await this.create(tab, 'auto');
  }

  async flush(tabs: NoteTab[]): Promise<void> {
    await Promise.all([...this.pending]);
    await Promise.all(tabs.map(tab => this.retry(tab)));
    const writes = tabs.filter(tab => this.onClose(tab) && this.status(tab).changed)
      .map(tab => this.create(tab, 'auto'));
    await Promise.all([...this.pending, ...writes]);
  }
}
