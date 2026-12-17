import type { NoteTab, PersistedSession } from './types';
import type { BackupSettings, VersionBackups } from './versions';
import { snapshotText } from './versions';

export type CloseChoice = 'save' | 'discard' | 'cancel';
export interface DirtyDocument {
  id: string;
  title: string;
  path?: string;
  backup: boolean;
  images: boolean;
}
interface CloseReply {
  ok: boolean;
  dirty?: DirtyDocument[];
  language?: string;
  warning?: string;
  session?: PersistedSession;
}
declare global {
  interface Window {
    __sevenNoteClose?: (phase: 'inspect' | 'apply' | 'verify' | 'cancel', token: string, choice: CloseChoice) => Promise<CloseReply>;
  }
}

export function isDirty(tab: NoteTab): boolean {
  if (tab.awaitingRemote) return false;
  return !!tab.restorePending || tab.content !== tab.savedContent;
}

export function changedDocument(tab: NoteTab, backups: VersionBackups): DirtyDocument {
  const host = tab.remote;
  return {
    id: tab.id, title: tab.title,
    path: host ? `SSH ${host.connectionId ? '' : '⊘ '}${host.hostAlias} [${host.identity?.slice(0, 10) ?? '?'}] · ${host.remotePath}` : tab.filePath ?? '',
    backup: backups.onClose(tab),
    images: snapshotText(tab.content) !== tab.content,
  };
}

function capture(tab: NoteTab) {
  return { tab, content: tab.content, saved: tab.savedContent, path: tab.filePath,
    edit: tab.editNumber, pending: !!tab.restorePending, remote: tab.remote };
}

// Keep the exact set of notes the user saw. A successful save may legitimately
// change the path or replace pending image URLs, but must not consume new edits.
export class CloseBatch {
  private readonly states: ReturnType<typeof capture>[];
  private cancelled = false;
  private applied = false;
  constructor(readonly token: string, readonly tabs: NoteTab[], private readonly all: boolean,
              private readonly settings: BackupSettings) {
    this.states = tabs.map(capture);
  }

  cancel() { this.cancelled = true; }

  // A transient disconnect changes the channel, not the note being closed.
  stopDiscardedWrites(stop: (tab: NoteTab) => void) {
    for (const {tab, edit, content} of this.states) {
      if (tab.editNumber === edit && tab.content === content && isDirty(tab)) stop(tab);
    }
  }

  valid(current: NoteTab[]) {
    return !this.cancelled && (!this.all || current.length === this.tabs.length) &&
      this.states.every(({ tab, content, saved, path, edit, pending, remote }) =>
        current.includes(tab) && tab.editNumber === edit && content === tab.content &&
        saved === tab.savedContent && path === tab.filePath && pending === !!tab.restorePending &&
        remote?.hostId === tab.remote?.hostId && remote?.identity === tab.remote?.identity &&
        remote?.remotePath === tab.remote?.remotePath);
  }

  verified(current: NoteTab[]) { return this.applied && this.valid(current); }

  async apply(choice: CloseChoice, current: () => NoteTab[], backups: VersionBackups,
              save: (tab: NoteTab) => Promise<boolean>, failed: (tab: NoteTab) => void,
              backupError: string): Promise<CloseReply> {
    if (choice === 'cancel' || !this.valid(current()) || this.applied) return { ok: false };
    if (choice === 'save') {
      for (const [index, tab] of this.tabs.entries()) {
        if (!isDirty(tab)) continue;
        if (!this.valid(current())) return { ok: false };
        if (!await save(tab) || isDirty(tab) || this.states[index].edit !== tab.editNumber) {
          if (!this.cancelled && current().includes(tab)) failed(tab);
          return { ok: false };
        }
        this.states[index] = capture(tab);
      }
    }
    if (!this.valid(current())) return { ok: false };
    let warning: string | undefined;
    try {
      await backups.flush(this.tabs, this.settings);
    } catch (error) {
      warning = backupError + ' · ' + String(error);
    }
    this.applied = this.valid(current());
    return { ok: this.applied, warning };
  }
}
