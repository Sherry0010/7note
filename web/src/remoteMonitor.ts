import { isNativeApp, nativeBridge, type RemoteStatus } from './bridge';
import type { Connection, NoteTab } from './types';
import { sshDefaults, type SSHSettings } from './sshSettings';

type Phase = 'online' | 'offline' | 'connecting' | 'stopped';
interface Host extends Connection {
  phase: Phase;
  healthAt: number;
  reconnectAt: number;
  attempt: number;
  checking: boolean;
  polling: boolean;
  imagesAt: number;
}
interface MonitorEvents {
  tabs(): NoteTab[];
  active(): NoteTab | undefined;
  connection(hostId: string, phase: Phase, restored: boolean): void;
  revision(tab: NoteTab, status: RemoteStatus): void;
  paths(): string[];
  images(revisions: Record<string, string>): void;
  error(message: string): void;
}

// Keep one health check, reconnect schedule and batched poll per host.
// Replacing the host state invalidates any outstanding network responses.
export class RemoteMonitor {
  private readonly hosts = new Map<string, Host>();
  private due = new WeakMap<NoteTab, number>();
  private overrides = new WeakMap<NoteTab, boolean>();
  settings = { ...sshDefaults };

  constructor(private events: MonitorEvents) {}

  start(): void {
    if (!isNativeApp()) return;
    let last = Date.now();
    const wake = () => {
      for (const [id, host] of this.hosts) {
        host.healthAt = 0;
        if (host.phase === 'offline') host.reconnectAt = 0;
        this.refresh(id);
      }
    };
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
    window.setInterval(() => {
      const now = Date.now();
      if (now - last > 5000) wake();
      last = now;
      for (const [id, host] of this.hosts) {
        if (host.phase === 'offline' && this.settings.reconnect && now >= host.reconnectAt) {
          void this.reconnect(id, host);
        } else if (host.phase === 'online') {
          if (now >= host.healthAt) this.verify(id);
          void this.poll(id, host);
        }
      }
    }, 500);
  }

  configure(settings: Partial<SSHSettings>): void {
    const old = this.settings;
    this.settings = { ...sshDefaults, ...settings };
    if (old.watch !== this.settings.watch) this.overrides = new WeakMap();
    this.due = new WeakMap();
    for (const host of this.hosts.values()) host.imagesAt = host.healthAt = 0;
  }

  watches(tab: NoteTab): boolean { return this.overrides.get(tab) ?? this.settings.watch; }
  toggle(tab: NoteTab): void {
    this.overrides.set(tab, !this.watches(tab));
    this.activate(tab);
  }

  phase(id: string): Phase { return this.hosts.get(id)?.phase ?? 'stopped'; }

  // A host list can arrive after a health check has replaced one of its channels.
  trackConnections(): (id: string) => boolean {
    const snapshot = new Map(this.hosts);
    return id => snapshot.get(id) === this.hosts.get(id);
  }

  connection(id: string): Connection | undefined {
    const host = this.hosts.get(id);
    return host?.phase === 'online' ? host : undefined;
  }

  set(id: string, phase: Phase, attempt = 0, binding?: Connection): void {
    if (phase === 'online' && (!binding?.identity || !binding.connectionId)) phase = 'stopped';
    const previous = this.hosts.get(id);
    if (previous?.phase === phase && phase !== 'connecting' &&
        (phase !== 'online' || previous.connectionId === binding?.connectionId)) return;
    const now = Date.now();
    const host: Host = {
      identity: binding?.identity, connectionId: binding?.connectionId,
      phase, attempt, checking: false, polling: false, imagesAt: 0,
      healthAt: now + this.settings.healthSeconds * 1000,
      reconnectAt: now + ([0, 3000, 10000, 30000][attempt] ?? 60000),
    };
    this.hosts.set(id, host);
    this.events.connection(id, phase, phase === 'online' && !!previous?.attempt);
    if (phase === 'online') this.refresh(id);
  }

  private async reconnect(id: string, host: Host): Promise<void> {
    this.set(id, 'connecting', host.attempt + 1);
    const attempt = this.hosts.get(id);
    const res = await nativeBridge.sshConnect({hostId: id, automatic: true}).catch(() => null);
    if (this.hosts.get(id) !== attempt) return;
    if (res?.connected) this.set(id, 'online', 0, res);
    else if (res?.manualDisconnect || res?.needsPassword) this.set(id, 'stopped');
    else this.set(id, 'offline', host.attempt + 1);
  }

  verify(id: string): void {
    const host = this.hosts.get(id);
    if (!host || host.checking || host.phase !== 'online') return;
    host.checking = true;
    void nativeBridge.sshHealth(id).catch(() => null).then(result => {
      if (host !== this.hosts.get(id)) return;
      host.checking = false;
      host.healthAt = Date.now() + this.settings.healthSeconds * 1000;
      if (!result?.connected) this.set(id, result?.manualDisconnect ? 'stopped' : 'offline');
      else if (host.connectionId !== result.connectionId) this.set(id, 'online', 0, result);
    });
  }

  activate(tab: NoteTab): void {
    if (!tab.remote) return;
    this.due.delete(tab);
    const host = this.hosts.get(tab.remote.hostId);
    if (host) {
      host.imagesAt = 0;
      void this.poll(tab.remote.hostId, host);
    }
  }

  refresh(id: string): void {
    const host = this.hosts.get(id);
    if (!host) return;
    for (const tab of this.events.tabs()) if (tab.remote?.hostId === id) this.due.delete(tab);
    host.imagesAt = 0;
    void this.poll(id, host);
  }

  async refreshImages(tab: NoteTab): Promise<void> {
    const id = tab.remote?.hostId;
    if (!id || tab !== this.events.active()) return;
    const paths = this.events.paths();
    if (!paths.length) return;
    const binding = tab.remote?.connectionId;
    if (!binding || binding !== this.connection(id)?.connectionId) return;
    const result = await nativeBridge.sshCheckFiles(binding, [], paths);
    if (tab.remote?.connectionId !== binding) return;
    if (result?.ok && this.events.active() === tab && tab.remote?.hostId === id) this.applyImages(result.images);
    else if (!result?.ok) this.verify(id);
  }

  private applyImages(images: Record<string, RemoteStatus>) {
    const revisions: Record<string, string> = {};
    for (const [path, state] of Object.entries(images)) {
      // A transient stat error is not evidence that the image was removed.
      if (state.revision) revisions[path] = state.revision;
      else if (state.missing) revisions[path] = 'missing';
    }
    this.events.images(revisions);
  }

  private async poll(id: string, host: Host): Promise<void> {
    if (host.polling || host.phase !== 'online' || !host.connectionId) return;
    const active = this.events.active();
    const now = Date.now();
    const due = this.events.tabs().filter(t => t.remote?.hostId === id && t.remote.connectionId === host.connectionId && !t.awaitingRemote &&
      this.watches(t) && (this.due.get(t) ?? 0) <= now);
    const refs = due.map(tab => ({ tab, remote: tab.remote!, revision: tab.remote!.revision }));
    const canCheckImages = active?.remote?.hostId === id && active.remote.connectionId === host.connectionId && !active.awaitingRemote &&
      this.settings.images && now >= host.imagesAt;
    const images = canCheckImages ? this.events.paths() : [];
    if (canCheckImages) host.imagesAt = now + this.settings.imageSeconds * 1000;
    if (!refs.length && !images.length) return;
    for (const tab of due) this.due.set(tab, now + 1000 *
      (tab === active ? this.settings.activeSeconds : this.settings.backgroundSeconds));
    host.polling = true;
    try {
      const result = await nativeBridge.sshCheckFiles(host.connectionId, [...new Set(refs.map(r => r.remote.remotePath))], images);
      if (host !== this.hosts.get(id)) return;
      if (!result?.ok) {
        this.verify(id);
        if (result?.error && !result.disconnected) this.events.error(result.error);
        return;
      }
      for (const {tab, remote, revision} of refs) {
        const status = result.files[remote.remotePath];
        if (status && this.events.tabs().includes(tab) && tab.remote === remote &&
            revision === remote.revision && this.watches(tab)) this.events.revision(tab, status);
      }
      if (images.length && active === this.events.active() && active?.remote?.hostId === id) {
        this.applyImages(result.images);
      }
    } catch (error) {
      this.verify(id);
      this.events.error(String(error));
    } finally { host.polling = false; }
  }
}
