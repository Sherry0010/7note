import type { MarkdownToken } from '@tiptap/core';
import { documentTokens, emptyParagraphs } from './blankParagraphs';
import { renderKatexHTML } from './math';
import type { Version, VersionDocument } from './versions';
import './versionHistory.css';

export interface HistoryContext {
  key: string;
  title: string;
  language: 'zh' | 'en';
  current: string;
  canCreate: boolean;
  disabledReason: string;
  list(key: string): Promise<Version[]>;
  documents(): Promise<VersionDocument[]>;
  read(key: string, id: string): Promise<string>;
  create(name: string, note: string): Promise<void>;
  restore(version: Version, content: string): Promise<void>;
  openCopy(title: string, content: string): void;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

// Reuse Tiptap's registered Markdown tokenizers without mounting an editor.
// Build inert nodes only. Raw HTML, links and image URLs must never load resources.
const previewTags: Record<string, keyof HTMLElementTagNameMap> = {
  paragraph: 'p', strong: 'strong', em: 'em', del: 's', blockquote: 'blockquote',
  textColor: 'span', textHighlight: 'mark', link: 'a', underline: 'u', sub: 'sub', sup: 'sup',
};
const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

function renderTokens(parent: HTMLElement, tokens: MarkdownToken[], imageLabel: string, topLevel = false): void {
  for (const [index, token] of tokens.entries()) {
    const text = token.text ?? token.raw ?? '';
    const children = token.tokens || [];
    const add = (tag: keyof HTMLElementTagNameMap, className = '') => {
      const node = element(tag, '', className);
      parent.append(node);
      return node;
    };
    switch (token.type) {
      case 'space': {
        if (!topLevel) break;
        const boundary = index === 0 || index === tokens.length - 1;
        const count = emptyParagraphs(token.raw ?? '', boundary) + (tokens.length === 1 ? 1 : 0);
        for (let i = 0; i < count; i++) add('p').append(element('br'));
        break;
      }
      case 'def': break;
      case 'hr': add('hr'); break;
      case 'br': add('br'); break;
      case 'code': add('pre').append(element('code', text)); break;
      case 'codespan': add('code').textContent = text; break;
      case 'image': add('span', 'vh-image').textContent = text ? `[${imageLabel} · ${text}]` : `[${imageLabel}]`; break;
      case 'html':
        if (/^\s*<img\b/i.test(text)) add('span', 'vh-image').textContent = `[${imageLabel}]`;
        else if (/^<br\s*\/?\s*>$/i.test(text)) add('br');
        else parent.append(text);
        break;
      case 'inlineMath': case 'blockMath': {
        const display = token.type === 'blockMath';
        add(display ? 'div' : 'span', display ? 'math-block' : 'math-inline').innerHTML = renderKatexHTML(token.latex, display);
        break;
      }
      case 'table': {
        const table = element('table');
        add('div', 'tableWrapper').append(table);
        for (const [i, row] of [token.header, ...token.rows].entries()) {
          const tr = element('tr');
          for (const [column, cell] of row.entries()) {
            const td = element(i ? 'td' : 'th');
            const align = token.align?.[column] ?? cell.align;
            if (align === 'left' || align === 'center' || align === 'right') td.style.textAlign = align;
            renderTokens(td, cell.tokens, imageLabel);
            tr.append(td);
          }
          table.append(tr);
        }
        break;
      }
      case 'list': case 'taskList': {
        const list = add(token.ordered ? 'ol' : 'ul');
        if (token.ordered && token.start) list.setAttribute('start', String(token.start));
        if (token.type === 'taskList') list.className = 'vh-tasks';
        for (const item of token.items || []) {
          const li = element('li');
          if (item.type === 'taskItem') li.append(item.checked ? '☑ ' : '☐ ');
          renderTokens(li, item.tokens || [], imageLabel);
          if (item.nestedTokens) renderTokens(li, item.nestedTokens, imageLabel);
          list.append(li);
        }
        break;
      }
      default: {
        const tag = token.type === 'heading'
          ? headings[(token.depth ?? 1) - 1]
          : previewTags[token.type ?? ''];
        const node = tag ? add(tag) : parent;
        if (token.type === 'textColor') node.style.color = token.color;
        if (token.type === 'textHighlight') node.style.backgroundColor = token.color;
        if (children.length) renderTokens(node, children, imageLabel);
        else node.append(text);
      }
    }
  }
}

export class VersionHistory {
  private readonly panel = element('dialog', '', 'vh-panel');
  private readonly prompt = element('dialog', '', 'vh-prompt');
  private ctx?: HistoryContext;
  private request = 0;
  private selected?: Version;
  private content?: string;
  private source = false;
  private busy = false;

  constructor(private readonly onClose: () => void) {
    this.panel.id = 'version-history';
    this.prompt.id = 'version-prompt';
    for (const dialog of [this.panel, this.prompt]) {
      dialog.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape' && !e.isComposing) {
          e.preventDefault();
          this.dismiss(dialog);
        }
      });
      dialog.addEventListener('cancel', e => { e.preventDefault(); this.dismiss(dialog); });
      dialog.addEventListener('click', e => {
        if (e.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) this.dismiss(dialog);
      });
      document.body.append(dialog);
    }
  }

  get isOpen(): boolean { return this.panel.open || this.prompt.open; }

  private dismiss(dialog: HTMLDialogElement): void {
    if (this.busy) return;
    if (dialog === this.prompt && this.panel.open) {
      this.prompt.close();
      this.prompt.replaceChildren();
    } else this.close();
  }

  close(): void {
    if (!this.isOpen || this.busy) return;
    this.request++;
    this.prompt.close();
    this.panel.close();
    this.prompt.replaceChildren();
    this.panel.replaceChildren();
    this.ctx = undefined;
    this.selected = undefined;
    this.content = undefined;
    queueMicrotask(this.onClose);
  }

  private get chooser() { return this.panel.querySelector<HTMLSelectElement>('#version-doc')!; }
  private get isCurrent() { return this.chooser.value === this.ctx?.key; }
  private el(id: string) { return this.panel.querySelector<HTMLElement>('#version-' + id)!; }
  private t(zh: string, en: string): string { return this.ctx?.language === 'zh' ? zh : en; }

  open(ctx: HistoryContext, create = false): void {
    if (this.isOpen) return;
    this.ctx = ctx;
    this.source = false;
    if (create && ctx.canCreate) {
      this.showPrompt();
      return;
    }
    const title = this.t('版本历史', 'Version history');
    this.panel.setAttribute('aria-label', title);
    this.panel.innerHTML = `
      <header class="vh-heading">
        <strong>${title}</strong>
        <select id="version-doc" aria-label="${this.t('选择文档', 'Choose document')}"></select>
        <button id="version-create" class="pill-btn primary">＋ ${this.t('创建版本', 'New version')}</button>
        <button id="version-close" class="icon-btn" aria-label="${this.t('返回编辑', 'Back to editor')}" title="Esc">
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.65">
            <path d="M4 4L16 16M16 4L4 16"/>
          </svg>
        </button>
      </header>
      <div id="version-error" role="alert" class="vh-error"></div>
      <div class="vh-body">
        <section class="vh-left">
          <div class="vh-tools">
            <div id="version-info" aria-live="polite"></div>
            <div class="seg-control">
              <button id="version-render">${this.t('渲染', 'Preview')}</button>
              <button id="version-source">${this.t('源码', 'Source')}</button>
            </div>
          </div>
          <div class="vh-scroll" tabindex="0"><article id="version-preview"></article></div>
          <footer>
            <span>${this.t('只读预览 · 不备份图片文件', 'Read-only · Image files excluded')}</span>
            <button id="version-copy" class="pill-btn">${this.t('打开为新草稿', 'Open as draft')}</button>
            <button id="version-restore" class="pill-btn primary">${this.t('恢复此版本', 'Restore')}</button>
          </footer>
        </section>
        <aside id="version-list" aria-label="${title}"></aside>
      </div>`;
    this.chooser.add(new Option(ctx.title + this.t(' · 当前文档', ' · Current document'), ctx.key));
    this.chooser.onchange = () => void this.load();
    this.el('close').onclick = () => this.close();
    this.el('create').onclick = () => this.showPrompt();
    this.el('restore').onclick = () => {
      if (this.isCurrent && this.selected && this.content !== undefined) this.showPrompt(this.selected);
    };
    this.el('copy').onclick = () => {
      if (this.content === undefined || this.chooser.value.startsWith('ssh:')) return;
      const content = this.content;
      const name = this.chooser.selectedOptions[0].dataset.title || ctx.title;
      this.close();
      ctx.openCopy(name, content);
    };
    this.el('render').onclick = () => { this.source = false; this.preview(); };
    this.el('source').onclick = () => { this.source = true; this.preview(); };
    this.panel.showModal();
    void this.load();
    void this.loadDocuments(ctx);
  }

  private async loadDocuments(ctx: HistoryContext): Promise<void> {
    try {
      const docs = await ctx.documents();
      if (ctx !== this.ctx || !this.panel.open) return;
      for (const item of docs) {
        if (item.key === ctx.key) continue;
        const opt = new Option(this.documentLabel(item), item.key);
        opt.dataset.title = item.title;
        this.chooser.add(opt);
      }
    } catch (error) {
      if (ctx === this.ctx && this.panel.open) this.el('error').textContent = String(error);
    }
  }

  private documentLabel(doc: VersionDocument): string {
    const where = doc.key.startsWith('draft:')
      ? this.t('草稿', 'Draft') + ' ' + new Date(doc.createdAt).toLocaleString()
      : doc.key.startsWith('archive:')
        ? this.t('原路径历史', 'Previous document') + ' · ' + doc.key.replace(/^archive:[^:]+:/, '')
        : doc.key.replace(/^local:/, '');
    return `${doc.title}  ·  ${where}`;
  }

  private kind(version: Version): string {
    return {
      manual: this.t('手动版本', 'Manual version'),
      auto: this.t('自动备份', 'Automatic backup'),
      initial: this.t('编辑前原稿', 'Original'),
      beforeRestore: this.t('恢复前备份', 'Before restore'),
      beforeReload: this.t('重新载入前备份', 'Before reload'),
      beforeOverwrite: this.t('覆盖前备份', 'Before overwrite'),
      restore: this.t('已恢复的版本', 'Restored version'),
    }[version.kind];
  }

  private async load(): Promise<void> {
    if (!this.ctx) return;
    const request = ++this.request;
    const ctx = this.ctx;
    const key = this.chooser.value;
    const list = this.el('list');
    list.replaceChildren();
    list.scrollTop = 0;
    this.el('error').textContent = '';
    this.el('create').classList.toggle('hidden', !this.isCurrent || !ctx.canCreate);
    this.selected = undefined;
    this.content = undefined;
    this.preview();
    try {
      const versions = await ctx.list(key);
      if (request !== this.request) return;
      if (this.isCurrent) {
        if (!ctx.canCreate) list.append(element('p', ctx.disabledReason, 'vh-note'));
        list.append(this.entry());
      }
      const locale = this.t('zh-CN', 'en-US');
      const format = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' });
      let lastDate = '';
      for (const version of versions) {
        const date = format.format(version.createdAt);
        if (lastDate !== date) list.append(element('h3', date));
        lastDate = date;
        list.append(this.entry(version));
      }
      if (versions.length === 0) list.append(element('p', this.t('暂无历史版本', 'No saved versions yet'), 'vh-note'));
      await this.select(versions[0]);
    } catch (error) {
      if (request === this.request) this.preview(String(error));
    }
  }

  private entry(version?: Version): HTMLButtonElement {
    const btn = element('button', '', 'vh-entry');
    btn.dataset.versionId = version?.id ?? '';
    const title = version ? version.name || this.kind(version) : this.t('当前内容', 'Current content');
    btn.append(element('strong', title));
    if (version) {
      const time = new Date(version.createdAt).toLocaleTimeString(this.t('zh-CN', 'en-GB'), { hour12: false });
      const info = version.name ? this.kind(version) : version.bytes < 1024 ? version.bytes + ' B' : (version.bytes / 1024).toFixed(1) + ' KB';
      btn.append(element('small', `${time}  ·  ${info}`));
      if (version.note) btn.append(element('span', version.note));
      btn.title = [title, version.note].filter(Boolean).join('\n');
    }
    btn.onclick = () => void this.select(version);
    return btn;
  }

  private async select(version?: Version): Promise<void> {
    if (!this.ctx) return;
    const request = ++this.request;
    this.panel.querySelectorAll<HTMLElement>('.vh-entry').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.versionId === (version?.id ?? '')));
    });
    this.selected = version;
    this.content = undefined;
    this.preview();
    try {
      const content = version ? await this.ctx.read(this.chooser.value, version.id) : this.isCurrent ? this.ctx.current : '';
      if (request !== this.request) return;
      this.content = content;
      this.preview();
    } catch (error) {
      if (request === this.request) this.preview(String(error));
    }
  }

  private preview(error?: string): void {
    const version = this.selected;
    const ready = this.content !== undefined;
    this.el('copy').classList.toggle('hidden', !ready || !version || this.chooser.value.startsWith('ssh:'));
    this.el('restore').classList.toggle('hidden', !ready || !version || !this.isCurrent || !this.ctx?.canCreate);
    for (const mode of ['render', 'source']) {
      const active = (mode === 'source') === this.source;
      this.el(mode).classList.toggle('active', active);
      this.el(mode).setAttribute('aria-pressed', String(active));
      this.el(mode).toggleAttribute('disabled', !ready);
    }
    const preview = this.el('preview');
    preview.parentElement!.scrollTop = 0;
    preview.className = '';
    const info = this.el('info');
    info.textContent = version ? (version.name || this.kind(version)) + ' · ' + new Date(version.createdAt).toLocaleString(this.t('zh-CN', 'en-GB'))
      : this.isCurrent ? this.t('当前内容', 'Current content') : '';
    info.title = info.textContent;
    if (error || !ready || this.content === '') {
      preview.className = error ? 'vh-error' : 'vh-note';
      preview.textContent = error || (ready ? this.t('内容为空', 'Empty document') : this.t('正在读取…', 'Loading…'));
      return;
    }

    preview.replaceChildren();
    if (!this.source) {
      try {
        preview.className = 'tiptap';
        renderTokens(preview, documentTokens(this.content!), this.t('图片', 'Image'), true);
        return;
      } catch {
        this.el('error').textContent = this.t('渲染失败，已显示源码。', 'Preview unavailable. Showing source.');
        this.source = true;
        this.preview();
        return;
      }
    }
    preview.className = 'vh-source';
    preview.textContent = this.content!;
  }

  private showPrompt(version?: Version): void {
    if (!this.ctx?.canCreate || this.prompt.open) return;
    const ctx = this.ctx;
    const content = this.content;
    const dialog = this.prompt;
    const title = this.t('创建版本', 'Create version');
    const restoreTitle = this.t('恢复此版本？', 'Restore this version?');
    dialog.setAttribute('aria-label', version ? restoreTitle : title);
    dialog.innerHTML = `
      <form>
        <h2>${version ? restoreTitle : title}</h2>
        <div class="vh-document"></div>
        ${version ? '' : `
          <label>${this.t('版本名称', 'Name')}<input id="version-name" maxlength="100" placeholder="${this.t('选填，例如「修改前」', 'Optional, e.g. Before review')}"></label>
          <label>${this.t('备注', 'Note')}<textarea id="version-note" rows="3" maxlength="500" placeholder="${this.t('选填', 'Optional')}"></textarea></label>`}
        <p>${ctx.key.startsWith('ssh:') ? this.t('备份保存在文档所在的服务器。', 'Backups are stored on the document’s server. ') : ''}${version
          ? this.t('将先备份当前文字，再恢复到编辑器。按 ⌘S 保存后才会写入原文件。', 'A backup of the current text will be made first. The file is only updated when you save with ⌘S.')
          : this.t('仅备份 Markdown 文字和图片链接。内嵌图片将替换为占位符。', 'Text and image links only. Embedded images become placeholders.')}</p>
        <div role="alert" class="vh-error"></div>
        <div class="vh-actions">
          <button type="button" class="pill-btn" id="version-cancel">${this.t('取消', 'Cancel')}</button>
          <button class="pill-btn primary" id="${version ? 'version-confirm' : 'version-submit'}">${version ? this.t('确认恢复', 'Restore') : title}</button>
        </div>
      </form>`;
    const form = dialog.querySelector('form')!;
    form.querySelector('.vh-document')!.textContent = version
      ? [ctx.title, version.name || this.kind(version), new Date(version.createdAt).toLocaleString()].join(' · ') : ctx.title;
    if (version && content?.includes('about:blank#image-not-backed-up')) {
      form.querySelector('p')!.append(this.t(' 此版本不含内嵌图片，将只恢复占位符。', ' Embedded images will be restored as placeholders.'));
    }
    const cancel = form.querySelector<HTMLButtonElement>('#version-cancel')!;
    cancel.onclick = () => this.dismiss(dialog);
    form.onsubmit = async e => {
      e.preventDefault();
      if (this.busy) return;
      this.busy = true;
      form.querySelectorAll('button').forEach(btn => btn.disabled = true);
      const errorBox = form.querySelector<HTMLElement>('.vh-error')!;
      errorBox.textContent = '';
      try {
        if (version) await ctx.restore(version, content!);
        else await ctx.create(form.querySelector<HTMLInputElement>('input')!.value.trim(), form.querySelector('textarea')!.value.trim());
      } catch (error) {
        errorBox.textContent = String(error);
        return;
      } finally {
        this.busy = false;
        form.querySelectorAll('button').forEach(btn => btn.disabled = false);
      }
      if (version || !this.panel.open) this.close();
      else {
        this.dismiss(dialog);
        void this.load();
      }
    };
    dialog.showModal();
    (form.querySelector('input') || cancel).focus();
  }
}
