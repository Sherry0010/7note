import { isNativeApp, nativeBridge } from './bridge';
import { readBlankParagraphs } from './blankParagraphs';
import { imageReferences } from './imageReferences';
import type { NoteTab, RemoteFileRef } from './types';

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
  if (tab.remote) return 'ssh:' + encodeURIComponent(tab.remote.connectionId || '') + ':' + tab.remote.remotePath;
  return tab.filePath ? 'local:' + tab.filePath : 'draft:' + tab.id;
}

// Keep Markdown paths intact. Clipboard images contain their pixels in the URL.
export function snapshotText(markdown: string): string | undefined {
  if (!/data:image\/|<img\b/i.test(markdown)) return markdown;
  const placeholder = 'about:blank#image-not-backed-up';
  try {
    const images = imageReferences(markdown, undefined, 'snapshot');
    let text = '', cursor = 0;
    for (const {start, end} of images) {
      text += markdown.slice(cursor, start) + placeholder;
      cursor = end;
    }
    return text + markdown.slice(cursor);
  } catch {
    // Do not guess which bytes to remove when the lexer cannot locate an image.
    return undefined;
  }
}

interface RetrySnapshot {
  text: string;
  remote?: RemoteFileRef;
  backupPath: string;
  inFlight?: string;
  before?: number;
}

interface TabBackup {
  timer?: number;
  since?: number;
  changed: boolean;
  firstEdit: boolean;
  closing?: BackupSettings;
  last?: Version;
  error?: string;
  binding?: Promise<void>;
  bindingError?: string;
  initialRetry?: RetrySnapshot;
  autoRetry?: RetrySnapshot;
}

export class VersionBackups {
  settings = { ...backupDefaults };
  private readonly states = new WeakMap<NoteTab, TabBackup>();
  private readonly pending = new Map<Promise<unknown>, {tab: NoteTab; initial: boolean}>();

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

  private automaticEvent(tab: NoteTab, event: 'onSave' | 'initial'): boolean {
    if (!this.automatic(tab) || !this.settings[event]) return false;
    const approved = this.status(tab).closing;
    return !tab.remote || !approved || (approved.auto && approved.remote && approved[event] &&
      approved.backupPath === this.settings.backupPath);
  }

  onClose(tab: NoteTab): boolean {
    return this.settings.onClose && this.automatic(tab);
  }

  configure(settings: Partial<BackupSettings>, tabs: NoteTab[]): void {
    const oldPath = this.settings.backupPath;
    this.settings = { ...backupDefaults, ...settings };
    for (const tab of tabs) {
      this.stop(tab);
      if (!this.settings.initial) delete this.status(tab).initialRetry;
      if (tab.remote && oldPath !== this.settings.backupPath) {
        const state = this.status(tab);
        delete state.last;
        state.changed ||= !tab.awaitingRemote && (tab.content !== tab.savedContent || !!tab.restorePending);
      }
      this.schedule(tab);
    }
  }

  private request<T>(request: Record<string, unknown>, tab?: NoteTab): Promise<T> {
    const remote = typeof request.key === 'string' && request.key.startsWith('ssh:');
    if (remote && (request.key as string).startsWith('ssh::')) return Promise.reject(new Error('SSH 连接身份尚未确认'));
    const task = nativeBridge.versions<T>(remote ? { ...request, backupPath: this.settings.backupPath } : request);
    if (!tab) return task;
    this.pending.set(task, {tab, initial: request.kind === 'initial'});
    const done = () => this.pending.delete(task);
    void task.then(done, done);
    return task;
  }

  async list(key: string, historyIdentity?: string): Promise<Version[]> {
    return (await this.request<{versions: Version[]}>({ op: 'list', key, historyIdentity })).versions;
  }

  async documents(key: string): Promise<VersionDocument[]> {
    return (await this.request<{documents: VersionDocument[]}>({ op: 'documents', key })).documents;
  }

  async read(key: string, id: string, historyIdentity?: string): Promise<string> {
    const { content } = await this.request<{content: string}>({ op: 'read', key, id, historyIdentity });
    return readBlankParagraphs(content);
  }

  // The native queue orders this before edits made immediately after opening.
  // Refresh only the history badge. Preserve dirty state, retries and timers.
  bindLocal(tab: NoteTab, change: { previousKey?: string; sameDocument?: boolean } = {}): void {
    if (!isNativeApp() || tab.remote || !tab.filePath || !tab.historyIdentity) return;
    const state = this.status(tab);
    const key = documentKey(tab);
    if (change.previousKey) delete state.last;
    const last = state.last;
    const task = this.request<{latest?: Version}>({
      op: 'bindLocal', key, title: tab.title, historyIdentity: tab.historyIdentity, ...change,
    }, tab).then(({latest}) => {
      if (state.binding !== task || key !== documentKey(tab)) return;
      delete state.bindingError;
      if (state.last === last) state.last = latest;
      this.notify(tab);
    }).catch(error => {
      if (state.binding !== task || key !== documentKey(tab)) return;
      delete state.last;
      state.bindingError = String(error);
      this.notify(tab, state.bindingError);
    });
    state.binding = task;
  }

  async ready(tab: NoteTab): Promise<void> {
    const state = this.status(tab);
    await state.binding;
    if (state.bindingError) throw Error(state.bindingError);
  }

  async create(tab: NoteTab, kind: Version['kind'], body: string | RetrySnapshot = tab.content, name = '', note = ''): Promise<Version> {
    if (!this.allowed(tab) || tab.awaitingRemote) throw new Error('文档尚未载入或备份未启用');
    const text = typeof body === 'string' ? body : body.text;
    // Retrying the current edited content is a new snapshot, not a historical insertion.
    const retry = typeof body !== 'string' && (kind === 'initial' || text !== tab.content);
    const key = documentKey(tab);
    const state = this.status(tab);
    // The local bridge writes in order. Queue a failed original before later snapshots.
    if (!tab.remote && kind !== 'initial' && state.initialRetry && !state.closing) {
      void this.retry(tab).catch(() => {});
    }
    const { days, count, mb, backupPath } = this.settings;
    const original = state.initialRetry;
    const previousAuto = state.autoRetry;
    const lastAtStart = state.last;
    const slot = kind === 'initial' ? 'initialRetry' : kind === 'auto' ? 'autoRetry' : undefined;
    const pending = slot && state[slot];
    if (pending) pending.inFlight = key;
    const current = () => !slot || !pending || (pending.inFlight === key && pending === state[slot]);
    // Finder moves carry this state and the queued local snapshots with them.
    // Save As gets a fresh state, and SSH results still require the exact channel.
    const sameDocument = () => key === documentKey(tab) ||
      (key.startsWith('local:') && !tab.remote && this.states.get(tab) === state);
    try {
      const content = snapshotText(text);
      if (content === undefined) throw Error('无法确定内嵌图片的位置，请检查 Markdown 格式后重试');
      const { version, latest = version, skipped, stored } = await this.request<{
        version: Version; latest?: Version; skipped?: boolean; stored?: boolean;
      }>({
        op: 'create', key, title: tab.title, kind, name, note,
        content, limits: { days, count, mb },
        ...(!tab.remote && tab.historyIdentity ? { historyIdentity: tab.historyIdentity } : {}),
        ...(retry ? {retry: true} : {}),
        ...(pending?.before ? {before: pending.before} : {}),
      }, tab);
      if (!version || (tab.remote && skipped && !stored)) {
        throw Error('未能保留此版本，请检查备份数量、期限和容量上限');
      }
      // Use the store's clock so a delayed original stays behind later edits.
      if (kind !== 'initial' && original && (!tab.remote || original.backupPath === backupPath)) {
        original.before = Math.min(original.before ?? version.createdAt, version.createdAt);
      }
      if (kind === 'manual' && state.autoRetry?.backupPath === backupPath &&
          (state.autoRetry === previousAuto || tab.content === text)) delete state.autoRetry;
      if (current() && sameDocument() && (!tab.remote || backupPath === this.settings.backupPath)) {
        if (!state.last || state.last.createdAt <= latest.createdAt) state.last = latest;
        if (kind === 'initial') delete state.initialRetry;
        if (kind === 'auto') delete state.autoRetry;
        if (state.initialRetry === undefined && state.autoRetry === undefined) state.error = undefined;
        // Only acknowledge the revision sent, never newer edits made during I/O.
        if (tab.content === text && kind !== 'initial' && kind !== 'beforeOverwrite') {
          state.changed = false;
          delete state.since;
          this.stop(tab);
        }
        this.notify(tab);
      }
      return version;
    } catch (err) {
      // Report the unresolved original even if its channel went offline before the reply.
      const interrupted = kind === 'initial' && pending && tab.remote && !tab.remote.connectionId;
      if (!current() || (kind === 'auto' && state.last !== lastAtStart && state.last?.kind === 'manual') ||
          (tab.remote && backupPath !== this.settings.backupPath) ||
          (!sameDocument() && !interrupted)) throw err;
      if (tab.remote && kind === 'auto') state.autoRetry = { text, remote: tab.remote, backupPath };
      state.error = String(err);
      this.notify(tab, state.error);
      throw err;
    } finally {
      if (pending?.inFlight === key) delete pending.inFlight;
    }
  }

  edited(tab: NoteTab, previous?: string): void {
    const state = this.status(tab);
    if (state.firstEdit && previous !== undefined && !tab.isDraft && this.automaticEvent(tab, 'initial')) {
      // The connection can disappear before its failure reply arrives.
      state.initialRetry = { text: previous, remote: tab.remote ?? undefined, backupPath: this.settings.backupPath };
      if (!tab.remote || tab.remote.connectionId) void this.create(tab, 'initial', previous).catch(() => {});
    }
    state.firstEdit = false;
    this.markChanged(tab);
  }

  markChanged(tab: NoteTab): void {
    const state = this.status(tab);
    if (!state.changed) delete state.since;
    state.changed = true;
    this.schedule(tab);
  }

  // Closing owns the backup decision until commit or cancellation. Keep the original deadline.
  beginClose(tabs: NoteTab[]): BackupSettings {
    for (const tab of tabs) {
      this.stop(tab);
      this.status(tab).closing = this.settings;
    }
    return this.settings;
  }

  resume(tabs: NoteTab[]): void {
    for (const tab of tabs) {
      delete this.status(tab).closing;
      this.schedule(tab);
    }
  }

  // One fixed deadline per changed document. Continued typing never postpones it.
  private schedule(tab: NoteTab): void {
    const state = this.status(tab);
    if (!state.changed || state.timer !== undefined || !this.automatic(tab)) return;
    // Reconfiguring a different option or reconnecting must not reset the
    // deadline for an already edited background tab.
    const now = Date.now();
    state.since ??= now;
    if (state.closing || (tab.remote && !tab.remote.connectionId)) return;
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

  async saved(tab: NoteTab, oldKey: string, explicit: boolean): Promise<void> {
    if (!isNativeApp()) return;
    const key = documentKey(tab);
    if (key !== oldKey) {
      if (oldKey.startsWith('draft:')) {
        await this.request({ op: 'associate', key: oldKey, newKey: key, title: tab.title, historyIdentity: tab.historyIdentity }, tab);
      } else {
        this.stop(tab);
        this.states.delete(tab);
        this.bindLocal(tab);
      }
      this.edited(tab);
    } else this.bindLocal(tab, { sameDocument: true });
    if (explicit && this.automaticEvent(tab, 'onSave')) {
      await this.create(tab, 'auto', tab.savedContent);
    } else if (!tab.remote && this.status(tab).initialRetry) {
      await this.retry(tab);
    }
  }

  connectionChanged(tab: NoteTab): void {
    this.stop(tab);
    if (tab.remote?.connectionId) this.schedule(tab);
  }

  async retry(tab: NoteTab, fromClose = false): Promise<void> {
    const remote = tab.remote;
    if (tab.awaitingRemote || !this.automatic(tab)) return;
    const state = this.status(tab);
    if (!remote) {
      const original = state.initialRetry;
      if (original && !original.remote && !original.inFlight && Boolean(state.closing) === fromClose &&
          this.automaticEvent(tab, 'initial')) await this.create(tab, 'initial', original.text);
      return;
    }
    if (!remote.identity || !remote.connectionId) return;
    const settings = this.settings;
    for (const kind of ['initial', 'auto'] as const) {
      if (tab.remote !== remote || settings !== this.settings || Boolean(state.closing) !== fromClose) return;
      // A new channel may retry an interrupted initial request. Let later edits settle first.
      for (const owner of this.pending.values()) if (owner.tab === tab && !owner.initial) return;
      if (kind === 'initial' && (!settings.initial || state.closing?.initial === false)) continue;
      const pending = kind === 'initial' ? state.initialRetry : state.autoRetry;
      if (pending && pending.inFlight !== documentKey(tab) &&
          pending.remote?.identity === remote.identity && pending.remote.remotePath === remote.remotePath &&
          pending.backupPath === this.settings.backupPath) await this.create(tab, kind, pending);
    }
  }

  async replacing(tab: NoteTab): Promise<void> {
    if (this.automatic(tab)) await this.create(tab, 'auto');
  }

  async flush(tabs: NoteTab[], settings: BackupSettings): Promise<void> {
    const closing = tabs.filter(tab => this.onClose(tab)).map(tab => ({tab, remote: tab.remote}));
    const relevant = [...this.pending].filter(([, owner]) => tabs.includes(owner.tab));
    const pending = await Promise.allSettled(relevant.map(([task]) => task));
    const results = await Promise.allSettled(closing.map(async ({tab, remote}) => {
      const allowed = () => {
        if (!this.onClose(tab) || this.status(tab).closing !== settings) return false;
        if (remote && (settings.backupPath !== this.settings.backupPath || tab.remote !== remote)) {
          throw Error('SSH 连接或备份目录已变更，未进行关闭备份');
        }
        return settings.auto && settings.onClose && (!remote || settings.remote);
      };
      if (!allowed()) return;
      let failure;
      try { await this.retry(tab, true); } catch (error) { failure = error; }
      // Failure to protect the original must not prevent backing up the newest edits.
      if (allowed() && this.status(tab).changed) await this.create(tab, 'auto');
      if (failure) throw failure;
    }));
    for (const result of [...pending, ...results]) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
}
