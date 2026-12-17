import { markImport } from './imageReferences';
import { Editor, Extension, InputRule, type JSONContent, Mark, type MarkdownRendererHelpers } from '@tiptap/core';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import Heading from '@tiptap/extension-heading';
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import Paragraph from '@tiptap/extension-paragraph';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import type { Slice } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { common, createLowlight } from 'lowlight';
import { BlockMath, closeMathPopover, InlineMath } from './math';
import type { CopiedFormat, FormattingState, NoteTab, OutlineItem } from './types';

const lowlight = createLowlight(common);

function inlineAtom(node: JSONContent) {
  return node.type === 'image' || node.type === 'inlineMath';
}

// Keep linked formulas and images in the same span as the surrounding link text.
// Escape only literal dollars, leaving math, code and URLs intact.
function renderInline(node: JSONContent, helpers: MarkdownRendererHelpers): string {
  const children = node.content ?? [];
  const linked = (n: JSONContent) => inlineAtom(n) && n.marks?.some(mark => mark.type === 'link');
  if (!children.some(n => n.text?.includes('$') || linked(n))) return helpers.renderChildren(children);
  let marker = '\uE000';
  const raw = JSON.stringify(children);
  while (raw.includes(marker)) marker += '\uE001';
  const values = ['\\$'];
  const escaped = children.map(n => {
    if (linked(n)) {
      const index = values.push(helpers.renderChildren([{ ...n, marks: [] }])) - 1;
      return { type: 'text', marks: n.marks, text: marker + index + marker };
    }
    return n.text?.includes('$') && !n.marks?.some(m => m.type === 'code')
      ? { ...n, text: n.text.replaceAll('$', marker + 0 + marker) } : n;
  });
  return helpers.renderChildren(escaped).replace(new RegExp(marker + '(\\d+)' + marker, 'g'), (_, i) => values[i]);
}

const PlainHeading = Heading.extend({
  renderMarkdown(node, helpers) {
    // A final space-separated run of hashes would close the ATX heading.
    const text = renderInline(node, helpers).replace(/(^|[ \t])(#+)(?=[ \t]*$)/, '$1\\$2');
    return `${'#'.repeat(node.attrs?.level ?? 1)} ${text}`;
  },
});

// The document renderer already joins blocks with two LFs. An empty block
// needs no extra text, even when the preceding paragraph is also empty.
const PlainParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    // Tiptap unwraps a lone Markdown image by default, but our images are inline.
    if (token.tokens?.length === 1 && token.tokens[0].type === 'image') {
      return helpers.createNode('paragraph', undefined, helpers.parseInline(token.tokens));
    }
    return this.parent!(token, helpers);
  },
  renderMarkdown(node, helpers) {
    return renderInline(node, helpers)
      .replace(/^( {0,3})(#{1,6}(?=\s|$)|[-+](?=\s|$)|(?:-+|=+)[ \t]*$)/gm, '$1\\$2')
      .replace(/^( {0,3}\d{1,9})([.)])(?=\s|$)/gm, '$1\\$2');
  },
});

const LANGUAGES = [
  'plaintext',
  'markdown',
  'swift',
  'typescript',
  'javascript',
  'python',
  'bash',
  'json',
  'html',
  'css',
  'sql',
  'go',
  'rust',
  'java',
  'cpp',
  'yaml',
];

const COPY_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

/** Gemini-style rounded code block card with language selector and copy button */
const GeminiCodeBlock = CodeBlockLowlight.extend({
  renderMarkdown(node, helpers) {
    const code = helpers.renderChildren(node.content ?? []);
    const language = node.attrs?.language || '';
    const delimiter = language.includes('`') ? '~' : '`';
    let size = 3;
    for (const run of code.matchAll(delimiter === '`' ? /`+/g : /~+/g)) {
      size = Math.max(size, run[0].length + 1);
    }
    const fence = delimiter.repeat(size);
    return `${fence}${language}\n${code}\n${fence}`;
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('div');
      dom.className = 'code-card';

      const header = document.createElement('div');
      header.className = 'code-card-header';
      header.contentEditable = 'false';

      const select = document.createElement('select');
      select.className = 'code-lang-select';
      select.title = '代码语言';

      const currentLang = (node.attrs.language as string) || 'plaintext';
      dom.dataset.lang = currentLang;
      const options = LANGUAGES.includes(currentLang) ? LANGUAGES : [currentLang, ...LANGUAGES];
      for (const lang of options) {
        const opt = document.createElement('option');
        opt.value = lang === 'plaintext' ? '' : lang;
        opt.textContent = lang;
        if ((lang === 'plaintext' && !node.attrs.language) || lang === currentLang) {
          opt.selected = true;
        }
        select.appendChild(opt);
      }

      select.addEventListener('change', () => {
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        editor
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, language: select.value || null });
            return true;
          })
          .run();
      });

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.innerHTML = `${COPY_ICON}<span>复制</span>`;

      let currentText = node.textContent;
      copyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        navigator.clipboard?.writeText(currentText).catch(() => {});
        const label = copyBtn.querySelector('span');
        if (label) {
          label.textContent = '已复制';
          window.setTimeout(() => {
            label.textContent = '复制';
          }, 1200);
        }
      });

      header.append(select, copyBtn);

      const pre = document.createElement('pre');
      const code = document.createElement('code');
      pre.appendChild(code);
      dom.append(header, pre);

      return {
        dom,
        contentDOM: code,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          currentText = updatedNode.textContent;
          const lang = (updatedNode.attrs.language as string) || '';
          dom.dataset.lang = lang || 'plaintext';
          if (select.value !== lang) {
            if (lang && !Array.from(select.options).some((o) => o.value === lang)) {
              const opt = document.createElement('option');
              opt.value = lang;
              opt.textContent = lang;
              select.appendChild(opt);
            }
            select.value = lang;
          }
          return true;
        },
        stopEvent(event) {
          return header.contains(event.target as globalThis.Node);
        },
        ignoreMutation(mutation) {
          return header.contains(mutation.target);
        },
      };
    };
  },
});

interface SearchState {
  query: string;
  activeIndex: number;
  matches: Array<{ from: number; to: number }>;
}

const searchPluginKey = new PluginKey<SearchState>('sevenNoteSearch');

function findMatchesInDoc(doc: Editor['state']['doc'], query: string): Array<{ from: number; to: number }> {
  if (!query) return [];
  const lowerQuery = query.toLowerCase();
  const matches: Array<{ from: number; to: number }> = [];

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const text = node.text.toLowerCase();
    let idx = text.indexOf(lowerQuery);
    while (idx !== -1) {
      matches.push({ from: pos + idx, to: pos + idx + query.length });
      idx = text.indexOf(lowerQuery, idx + Math.max(1, query.length));
    }
  });
  return matches;
}

const SearchHighlight = Extension.create({
  name: 'searchHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin<SearchState>({
        key: searchPluginKey,
        state: {
          init: () => ({ query: '', activeIndex: 0, matches: [] }),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(searchPluginKey) as { query: string; activeIndex: number } | undefined;
            if (meta) {
              const matches = findMatchesInDoc(newState.doc, meta.query);
              const activeIndex = matches.length ? ((meta.activeIndex % matches.length) + matches.length) % matches.length : 0;
              return { query: meta.query, activeIndex, matches };
            }
            if (tr.docChanged && prev.query) {
              const matches = findMatchesInDoc(newState.doc, prev.query);
              const activeIndex = matches.length ? Math.min(prev.activeIndex, matches.length - 1) : 0;
              return { query: prev.query, activeIndex, matches };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            const s = searchPluginKey.getState(state);
            if (!s || !s.matches.length) return DecorationSet.empty;
            const decorations = s.matches.map((m, i) =>
              Decoration.inline(m.from, m.to, {
                class: i === s.activeIndex ? 'search-match-active' : 'search-match',
              }),
            );
            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

type HeadingFoldMeta =
  | { type: 'toggle'; pos: number }
  | { type: 'toggleAll'; fold: boolean }
  | { type: 'unfoldPos'; pos: number }
  | { type: 'setIndices'; indices: number[] };

const headingFoldPluginKey = new PluginKey<Set<number>>('sevenNoteHeadingFold');

interface TopBlockInfo {
  pos: number;
  end: number;
  isHeading: boolean;
  level: number;
  foldable: boolean;
}

function inspectTopLevelBlocks(doc: Editor['state']['doc']): TopBlockInfo[] {
  const blocks: TopBlockInfo[] = [];
  doc.forEach((node, offset) => {
    const isHeading = node.type.name === 'heading';
    const level = isHeading ? Number(node.attrs.level) || 1 : 0;
    blocks.push({
      pos: offset,
      end: offset + node.nodeSize,
      isHeading,
      level,
      foldable: false,
    });
  });

  for (let i = 0; i < blocks.length; i++) {
    const cur = blocks[i];
    if (!cur.isHeading || cur.level < 1 || cur.level > 5) continue;
    const next = blocks[i + 1];
    if (next && (!next.isHeading || next.level > cur.level)) {
      cur.foldable = true;
    }
  }
  return blocks;
}

function findFoldRangeEnd(blocks: TopBlockInfo[], headingIdx: number): number {
  const level = blocks[headingIdx].level;
  let end = blocks[headingIdx].end;
  for (let i = headingIdx + 1; i < blocks.length; i++) {
    if (blocks[i].isHeading && blocks[i].level <= level) break;
    end = blocks[i].end;
  }
  return end;
}

function unfoldAncestorsOfPos(doc: Editor['state']['doc'], folded: Set<number>, targetPos: number): Set<number> {
  if (folded.size === 0) return folded;
  const blocks = inspectTopLevelBlocks(doc);
  let changed = false;
  const next = new Set(folded);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b.foldable || !next.has(b.pos)) continue;
    const rangeEnd = findFoldRangeEnd(blocks, i);
    if (targetPos >= b.end && targetPos < rangeEnd) {
      next.delete(b.pos);
      changed = true;
    }
  }
  return changed ? next : folded;
}

const HeadingFold = Extension.create({
  name: 'headingFold',
  addProseMirrorPlugins() {
    return [
      new Plugin<Set<number>>({
        key: headingFoldPluginKey,
        state: {
          init: () => new Set<number>(),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(headingFoldPluginKey) as HeadingFoldMeta | undefined;
            let next = prev;
            if (tr.docChanged && prev.size > 0) {
              const mapped = new Set<number>();
              for (const oldPos of prev) {
                const res = tr.mapping.mapResult(oldPos, 1);
                if (!res.deleted) {
                  mapped.add(res.pos);
                }
              }
              next = mapped;
            }

            const blocks = inspectTopLevelBlocks(newState.doc);
            const foldablePosSet = new Set(blocks.filter((b) => b.foldable).map((b) => b.pos));

            if (next.size > 0) {
              let pruned = false;
              const valid = new Set<number>();
              for (const p of next) {
                if (foldablePosSet.has(p)) valid.add(p);
                else pruned = true;
              }
              if (pruned) next = valid;
            }

            if (meta?.type === 'toggle') {
              const updated = new Set(next);
              if (updated.has(meta.pos)) {
                updated.delete(meta.pos);
              } else if (foldablePosSet.has(meta.pos)) {
                updated.add(meta.pos);
              }
              return updated;
            }

            if (meta?.type === 'toggleAll') {
              return meta.fold ? new Set(foldablePosSet) : new Set<number>();
            }

            if (meta?.type === 'unfoldPos') {
              return unfoldAncestorsOfPos(newState.doc, next, meta.pos);
            }

            if (meta?.type === 'setIndices') {
              const headingBlocks = blocks.filter((b) => b.isHeading && b.level >= 1 && b.level <= 5);
              const restored = new Set<number>();
              for (const idx of meta.indices) {
                const blk = headingBlocks[idx];
                if (blk && blk.foldable) restored.add(blk.pos);
              }
              return restored;
            }

            // Auto-unfold if the cursor or selection lands inside a folded block (e.g. pressing Enter or arrow keys)
            if (next.size > 0 && (tr.selectionSet || tr.docChanged)) {
              let unfolded = unfoldAncestorsOfPos(newState.doc, next, newState.selection.from);
              if (newState.selection.to !== newState.selection.from) {
                unfolded = unfoldAncestorsOfPos(newState.doc, unfolded, newState.selection.to);
              }
              next = unfolded;
            }

            return next;
          },
        },
        props: {
          decorations(state) {
            const folded = headingFoldPluginKey.getState(state) ?? new Set<number>();
            const blocks = inspectTopLevelBlocks(state.doc);
            if (blocks.length === 0) return DecorationSet.empty;

            const decorations: Decoration[] = [];
            let hiddenUnderLevel: number | null = null;

            for (const blk of blocks) {
              if (hiddenUnderLevel !== null) {
                if (blk.isHeading && blk.level <= hiddenUnderLevel) {
                  hiddenUnderLevel = null;
                } else {
                  decorations.push(
                    Decoration.node(blk.pos, blk.end, {
                      class: 'is-folded-hidden',
                    }),
                  );
                  continue;
                }
              }

              if (!blk.foldable) continue;
              const isFolded = folded.has(blk.pos);

              decorations.push(
                Decoration.node(blk.pos, blk.end, {
                  class: isFolded ? 'is-folded-heading' : 'is-foldable-heading',
                }),
              );

              decorations.push(
                Decoration.widget(
                  blk.pos + 1,
                  (view) => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = isFolded ? 'heading-fold-btn is-folded' : 'heading-fold-btn';
                    btn.contentEditable = 'false';
                    btn.setAttribute('aria-label', isFolded ? '展开章节内容' : '折叠章节内容');
                    btn.setAttribute('aria-expanded', isFolded ? 'false' : 'true');
                    btn.title = isFolded
                      ? '点击展开内容（⌥点击展开全部）'
                      : '点击折叠内容（⌥点击折叠全部）';
                    btn.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><path d="M2.6 1.5L8.2 5L2.6 8.5Z"/></svg>`;
                    btn.addEventListener('mousedown', (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    });
                    btn.addEventListener('click', (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const headingEl = btn.parentElement;
                      if (!headingEl) return;
                      if (e.altKey) {
                        const tr = view.state.tr.setMeta(headingFoldPluginKey, {
                          type: 'toggleAll',
                          fold: !isFolded,
                        } satisfies HeadingFoldMeta);
                        view.dispatch(tr);
                        return;
                      }
                      const rawPos = view.posAtDOM(headingEl, 0);
                      const $p = view.state.doc.resolve(rawPos);
                      const livePos = $p.depth > 0 ? $p.before(1) : blk.pos;
                      let tr = view.state.tr;

                      // If folding a section that currently contains the cursor, move cursor onto the heading first
                      if (!isFolded) {
                        const curBlocks = inspectTopLevelBlocks(view.state.doc);
                        const hIdx = curBlocks.findIndex((b) => b.pos === livePos);
                        if (hIdx !== -1) {
                          const rangeEnd = findFoldRangeEnd(curBlocks, hIdx);
                          const sel = view.state.selection;
                          if (sel.from >= curBlocks[hIdx].end && sel.from < rangeEnd) {
                            const safePos = Math.max(livePos + 1, curBlocks[hIdx].end - 1);
                            tr = tr.setSelection(TextSelection.near(view.state.doc.resolve(safePos)));
                          }
                        }
                      }

                      tr = tr.setMeta(headingFoldPluginKey, {
                        type: 'toggle',
                        pos: livePos,
                      } satisfies HeadingFoldMeta);
                      view.dispatch(tr);
                    });
                    return btn;
                  },
                  { side: -1, ignoreSelection: true, key: `fold-btn-${blk.pos}-${isFolded ? '1' : '0'}` },
                ),
              );

              if (isFolded) {
                hiddenUnderLevel = blk.level;
                decorations.push(
                  Decoration.widget(
                    blk.end - 1,
                    (view) => {
                      const pill = document.createElement('span');
                      pill.className = 'heading-fold-pill';
                      pill.contentEditable = 'false';
                      pill.textContent = '···';
                      pill.title = '点击展开已折叠内容';
                      pill.addEventListener('mousedown', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      });
                      pill.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const headingEl = pill.parentElement;
                        if (!headingEl) return;
                        const rawPos = view.posAtDOM(headingEl, 0);
                        const $p = view.state.doc.resolve(rawPos);
                        const livePos = $p.depth > 0 ? $p.before(1) : blk.pos;
                        const tr = view.state.tr.setMeta(headingFoldPluginKey, {
                          type: 'toggle',
                          pos: livePos,
                        } satisfies HeadingFoldMeta);
                        view.dispatch(tr);
                      });
                      return pill;
                    },
                    { side: 1, ignoreSelection: true, key: `fold-pill-${blk.pos}` },
                  ),
                );
              }
            }

            return DecorationSet.create(state.doc, decorations);
          },
        },
      }),
    ];
  },
});

function escapeAttr(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function markdownLink(label: string, href: string, title?: string): string {
  const url = /[\s()<>\\]/.test(href) ? `<${href.replace(/[<>\\]/g, '\\$&')}>` : href;
  const caption = title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : '';
  return `[${label}](${url}${caption})`;
}

const MarkdownLink = Link.extend({
  parseMarkdown(token, helpers) {
    const attrs = { href: token.href, title: token.title || null };
    const content = helpers.parseInline(token.tokens ?? []);
    // Tiptap applies Markdown marks to text only.
    for (const child of content) {
      if (inlineAtom(child)) (child.marks ??= []).push({ type: 'link', attrs });
    }
    return helpers.applyMark('link', content, attrs);
  },
  renderMarkdown(node, helpers) {
    return markdownLink(helpers.renderChildren(node), node.attrs?.href ?? '', node.attrs?.title);
  },
});

function resolveDisplayImageSrc(rawSrc: string, baseDir: string | null, remoteHostId: string | null): string {
  if (!rawSrc) return '';
  if (/^(https?:|data:|blob:)/i.test(rawSrc)) return rawSrc;
  if (/^(localimg|remoteimg|file):/i.test(rawSrc)) {
    try {
      const url = new URL(rawSrc);
      if (url.protocol === 'remoteimg:') {
        const channels = url.searchParams.getAll('host');
        return remoteHostId && channels.length === 1 && channels[0] === remoteHostId ? rawSrc : 'about:blank';
      }
      if (remoteHostId) return 'about:blank';
      if (url.protocol === 'localimg:') return rawSrc;
      if (url.host && url.host !== 'localhost') return 'about:blank';
      rawSrc = url.pathname;
    } catch { return 'about:blank'; }
  }
  const decoded = (() => {
    try {
      return decodeURIComponent(rawSrc);
    } catch {
      return rawSrc;
    }
  })();

  let absPath = decoded;
  if (!decoded.startsWith('/')) {
    if (!baseDir) return rawSrc;
    const parts = `${baseDir}/${decoded}`.split('/');
    const stack: string[] = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') stack.pop();
      else stack.push(part);
    }
    absPath = `/${stack.join('/')}`;
  }
  if (remoteHostId) {
    return `remoteimg://file?host=${encodeURIComponent(remoteHostId)}&path=${encodeURIComponent(absPath)}`;
  }
  return `localimg://file?path=${encodeURIComponent(absPath)}`;
}

let activeImageBaseDir: string | null = null;
let activeRemoteHostId: string | null = null;
const imageSources = new WeakMap<HTMLImageElement, { raw: string; url: string }>();

function setImageSource(img: HTMLImageElement, raw: string): void {
  const url = resolveDisplayImageSrc(raw, activeImageBaseDir, activeRemoteHostId);
  // A width/alt edit must not drop the revision from a refreshed preview.
  if (imageSources.get(img)?.url !== url) img.src = url;
  imageSources.set(img, { raw, url });
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

/** Gemini-style 8-direction resizable image node with lossless Markdown/HTML width persistence */
const GeminiImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => {
          const raw = el.getAttribute('width') || el.style.width;
          const num = raw ? parseInt(raw, 10) : NaN;
          return Number.isFinite(num) && num > 0 ? num : null;
        },
        renderHTML: (attrs) => (attrs.width ? { width: String(attrs.width) } : {}),
      },
      height: {
        default: null,
        renderHTML: () => ({}),
      },
    };
  },

  renderMarkdown: (node) => {
    const src = String(node.attrs?.src ?? '');
    const alt = String(node.attrs?.alt ?? '');
    const title = String(node.attrs?.title ?? '');
    const width = Number(node.attrs?.width);

    let image: string;
    const sized = Number.isFinite(width) && width > 0;
    if (sized || /\\(?:[\[\]]|$)/.test(alt)) {
      const altPart = alt ? ` alt="${escapeAttr(alt)}"` : '';
      const titlePart = title ? ` title="${escapeAttr(title)}"` : '';
      const size = sized ? ` width="${Math.round(width)}"` : '';
      image = `<img src="${escapeAttr(src)}"${altPart}${titlePart}${size} />`;
    } else {
      image = '!' + markdownLink(alt.replace(/[\[\]]/g, '\\$&'), src, title);
    }
    const link = node.marks?.find(mark => mark.type === 'link');
    return link ? markdownLink(image, link.attrs?.href ?? '', link.attrs?.title) : image;
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('span');
      dom.className = 'image-node';

      const frame = document.createElement('span');
      frame.className = 'image-frame';

      const img = document.createElement('img');
      img.draggable = false;

      const badge = document.createElement('span');
      badge.className = 'image-size-badge';

      const applyAttrs = (n: typeof node) => {
        setImageSource(img, String(n.attrs.src ?? ''));
        if (n.attrs.alt) img.alt = String(n.attrs.alt);
        else img.removeAttribute('alt');
        if (n.attrs.title) img.title = String(n.attrs.title);
        else img.removeAttribute('title');

        const w = Number(n.attrs.width);
        img.style.width = Number.isFinite(w) && w > 0 ? `${Math.round(w)}px` : '';
      };

      applyAttrs(node);

      const commitWidth = (width: number | null) => {
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        editor.chain().setNodeSelection(pos).updateAttributes(this.name, { width }).run();
      };

      const startDrag = (dir: ResizeDir, event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();

        const rect = img.getBoundingClientRect();
        const startX = event.clientX;
        const startY = event.clientY;
        const startWidth = rect.width || img.naturalWidth || 200;
        const startHeight = rect.height || img.naturalHeight || 200;
        const ratio = startWidth / Math.max(1, startHeight);
        const containerWidth = dom.parentElement?.clientWidth || 720;
        let currentWidth = Math.round(startWidth);

        const updateBadge = (w: number) => {
          badge.textContent = `${w} × ${Math.round(w / ratio)}`;
        };

        frame.classList.add('is-resizing');
        updateBadge(currentWidth);

        const onMove = (moveEvent: MouseEvent) => {
          const dx = moveEvent.clientX - startX;
          const dy = moveEvent.clientY - startY;

          let nextWidth = startWidth;
          if (dir === 'e') {
            nextWidth = startWidth + dx;
          } else if (dir === 'w') {
            nextWidth = startWidth - dx;
          } else if (dir === 's') {
            nextWidth = (startHeight + dy) * ratio;
          } else if (dir === 'n') {
            nextWidth = (startHeight - dy) * ratio;
          } else {
            const sx = dir.includes('e') ? 1 : -1;
            const sy = dir.includes('s') ? 1 : -1;
            const byX = startWidth + sx * dx;
            const byY = (startHeight + sy * dy) * ratio;
            nextWidth = Math.abs(dx / startWidth) >= Math.abs(dy / startHeight) ? byX : byY;
          }

          currentWidth = Math.round(Math.min(containerWidth, Math.max(80, nextWidth)));
          img.style.width = `${currentWidth}px`;
          updateBadge(currentWidth);
        };

        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          frame.classList.remove('is-resizing');
          commitWidth(currentWidth);
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };

      const resetWidth = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        img.style.width = '';
        commitWidth(null);
      };

      frame.append(img, badge);

      for (const dir of RESIZE_DIRS) {
        const handle = document.createElement('span');
        handle.className = `image-handle image-handle-${dir}`;
        handle.title = '拖动缩放（双击还原）';
        handle.addEventListener('mousedown', (e) => startDrag(dir, e));
        handle.addEventListener('dblclick', resetWidth);
        frame.appendChild(handle);
      }

      dom.appendChild(frame);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          applyAttrs(updatedNode);
          return true;
        },
        selectNode() {
          frame.classList.add('is-selected');
        },
        deselectNode() {
          frame.classList.remove('is-selected');
        },
        stopEvent(event) {
          const target = event.target as HTMLElement | null;
          return Boolean(target?.closest('.image-handle'));
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});

function findBalancedHtmlClose(src: string, openLen: number, tagName: string): number {
  const re = new RegExp(`\\\\[\\s\\S]|\`+|</?${tagName}(?:\\s[^>]*)?>`, 'gi');
  re.lastIndex = openLen;
  let depth = 1;
  let match = re.exec(src);
  while (match) {
    const tok = match[0];
    if (tok.startsWith('`')) {
      const codeSpan = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(src.slice(match.index));
      if (codeSpan) re.lastIndex = match.index + codeSpan[0].length;
    } else if (!tok.startsWith('\\')) {
      if (tok.toLowerCase().startsWith(`</${tagName}`)) {
        depth--;
        if (depth === 0) return match.index;
      } else {
        depth++;
      }
    }
    match = re.exec(src);
  }
  return -1;
}

/** Inline text color mark with lossless <span style="color: ..."> Markdown round-trip */
const TextColor = Mark.create({
  name: 'textColor',

  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (el) => el.style.color || null,
        renderHTML: (attrs) => (attrs.color ? { style: `color: ${attrs.color}` } : {}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[style]',
        getAttrs: (el) => {
          const color = (el as HTMLElement).style.color;
          return color ? { color } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes, 0];
  },

  parseMarkdown(token, helpers) {
    return helpers.applyMark(this.name, helpers.parseInline(token.tokens || []), {
      color: (token as { color?: string }).color || null,
    });
  },

  renderMarkdown(node, helpers) {
    const color = node.attrs?.color as string | undefined;
    const inner = helpers.renderChildren(node);
    return color ? `<span style="color: ${escapeAttr(color)}">${inner}</span>` : inner;
  },

  markdownTokenizer: {
    name: 'textColor',
    level: 'inline',
    start(src) {
      return src.search(/<span\s+style=["'][^"']*color\s*:/i);
    },
    tokenize(src, _tokens, lexer) {
      const open = /^<span\s+style=["']\s*color\s*:\s*([^;"']+)\s*;?\s*["']>/i.exec(src);
      if (!open) return;
      const closeIdx = findBalancedHtmlClose(src, open[0].length, 'span');
      if (closeIdx === -1) return;
      const text = src.slice(open[0].length, closeIdx);
      if (!text) return;
      const closeTagLen = '</span>'.length;
      return {
        type: 'textColor',
        raw: src.slice(0, closeIdx + closeTagLen),
        color: open[1].trim(),
        text,
        tokens: lexer.inlineTokens(text),
      };
    },
  },
});

/** Inline background highlight mark with lossless <mark style="background-color: ..."> Markdown round-trip */
const TextHighlight = Mark.create({
  name: 'textHighlight',

  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (el) => el.style.backgroundColor || null,
        renderHTML: (attrs) => (attrs.color ? { style: `background-color: ${attrs.color}` } : {}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'mark',
        getAttrs: (el) => ({
          color: (el as HTMLElement).style.backgroundColor || 'rgba(251, 188, 4, 0.28)',
        }),
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['mark', HTMLAttributes, 0];
  },

  parseMarkdown(token, helpers) {
    return helpers.applyMark(this.name, helpers.parseInline(token.tokens || []), {
      color: (token as { color?: string }).color || 'rgba(251, 188, 4, 0.28)',
    });
  },

  renderMarkdown(node, helpers) {
    const color = node.attrs?.color as string | undefined;
    const inner = helpers.renderChildren(node);
    return color ? `<mark style="background-color: ${escapeAttr(color)}">${inner}</mark>` : inner;
  },

  markdownTokenizer: {
    name: 'textHighlight',
    level: 'inline',
    start(src) {
      return src.search(/<mark(?:\s|>)/i);
    },
    tokenize(src, _tokens, lexer) {
      const open = /^<mark(?:\s+style=["']\s*background-color\s*:\s*([^;"']+)\s*;?\s*["'])?>/i.exec(src);
      if (!open) return;
      const closeIdx = findBalancedHtmlClose(src, open[0].length, 'mark');
      if (closeIdx === -1) return;
      const text = src.slice(open[0].length, closeIdx);
      if (!text) return;
      const closeTagLen = '</mark>'.length;
      return {
        type: 'textHighlight',
        raw: src.slice(0, closeIdx + closeTagLen),
        color: open[1]?.trim() || 'rgba(251, 188, 4, 0.28)',
        text,
        tokens: lexer.inlineTokens(text),
      };
    },
  },
});

/** TaskItem that seamlessly converts `- ` bullet items into checkboxes when typing `[ ] `, `[] `, or `[x] ` */
const GeminiTaskItem = TaskItem.extend({
  addInputRules() {
    return [
      new InputRule({
        find: /^\s*\[([ xX]?)\]\s$/,
        handler: ({ state, range, match, chain }) => {
          if (state.selection.$from.parent.type.name === 'codeBlock') return null;
          if (this.editor.isActive('taskItem')) return null;

          const checked = match[1]?.toLowerCase() === 'x';
          const c = chain().deleteRange(range);
          if (this.editor.isActive('bulletList')) {
            c.liftListItem('listItem');
          }
          c.toggleTaskList().updateAttributes('taskItem', { checked }).run();
        },
      }),
    ];
  },
});

function looksLikeMarkdown(text: string): boolean {
  if (text.length < 2) return false;
  return /(^#{1,6}\s|^>\s|^[-*+]\s|^\d+\.\s|^```|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|^\|.+\||\$[^\s$][^$\n]*\$|\$\$|\\\(.*\\\)|\\\[[\s\S]*\\\])/m.test(text);
}

export interface MarkdownEditorOptions {
  element: HTMLElement;
  onUpdate: () => void;
  onSelectionUpdate: () => void;
  onOpenLink: (url: string) => void;
  activeTab: () => NoteTab | undefined;
  importsFinished: (tab: NoteTab) => void;
  importFailed: (reason?: 'code') => void;
  imported: (tab: NoteTab, markdown: string) => void;
}

// A copied image may be an editor fragment with no clipboard file or plain text.
function containsImage(slice?: Slice): boolean {
  let found = false;
  slice?.content.descendants(node => {
    if (node.type.name === 'image') found = true;
    return !found;
  });
  return found;
}

export class MarkdownEditor {
  readonly editor: Editor;
  // Keep one mounted view, but never share its document, selection or undo stacks.
  private readonly tabStates = new WeakMap<NoteTab, { markdown: string; state: EditorState }>();
  private suppressUpdate = false;
  private readonly reading = new WeakMap<NoteTab, Map<Promise<boolean>, (tr: Transaction) => void>>();

  pendingImages(tab: NoteTab) { return [...(this.reading.get(tab)?.keys() ?? [])]; }

  // Also map pending selections through background edits and saved image URL updates.
  private mapImages(tab: NoteTab, transactions: readonly Transaction[]) {
    const jobs = this.reading.get(tab);
    if (jobs?.size) for (const tr of transactions) for (const track of jobs.values()) track(tr);
  }

  private importImages(opts: MarkdownEditorOptions, files: File[], pos?: number) {
    const tab = opts.activeTab();
    if (!tab || tab.awaitingRemote) return;
    let { doc } = this.editor.state;
    const initial = pos === undefined ? this.editor.state.selection : TextSelection.near(doc.resolve(pos));
    if (initial.$from.parent.type.spec.code || initial.$to.parent.type.spec.code) {
      opts.importFailed('code');
      return;
    }
    const selected = initial.content();
    let bookmark = initial.getBookmark();
    const jobs = this.reading.get(tab) ?? new Map<Promise<boolean>, (tr: Transaction) => void>();
    this.reading.set(tab, jobs);
    const previous = this.pendingImages(tab).at(-1);
    const read = Promise.all(files.map(file => new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reader.onabort = () => reject(new Error('image read failed'));
      reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject();
      reader.readAsDataURL(file);
    }))).catch(() => null);
    // File reads run in parallel. Insert in the order the user pasted the files.
    const job = Promise.all([previous, read]).then(([, urls]) => {
      if (!urls) throw Error('image read failed');
      const active = tab === opts.activeTab();
      const cached = this.tabStates.get(tab);
      const state = active ? this.editor.state : cached?.markdown === tab.content ? cached.state : undefined;
      if (!state || state.doc !== doc || !this.editor.markdown) throw Error('document changed');
      const target = bookmark.resolve(doc);
      if (target.$from.parent.type.spec.code || target.$to.parent.type.spec.code) {
        opts.importFailed('code');
        return false;
      }
      if (!target.content().eq(selected)) throw Error('selection changed');
      const tr = closeHistory(state.tr).setSelection(target);
      for (const [i, url] of urls.entries()) {
        const steps = tr.steps.length;
        tr.replaceSelectionWith(state.schema.nodes.image.create({ src: markImport(tab, url), alt: files[i].name }));
        if (tr.steps.length === steps) throw Error('image insertion failed');
      }
      if (!target.eq(state.selection) && pos === undefined) {
        tr.setSelection(state.selection.map(tr.doc, tr.mapping));
      }
      if (active) this.editor.view.dispatch(tr);
      else {
        const {state: updated, transactions} = state.applyTransaction(tr);
        this.mapImages(tab, transactions);
        const markdown = this.editor.markdown.serialize(updated.doc.toJSON());
        this.tabStates.set(tab, { state: updated, markdown });
        opts.imported(tab, markdown);
      }
      return true;
    }).catch(() => {
      opts.importFailed();
      return false;
    }).finally(() => {
      jobs.delete(job);
      if (!jobs.size) {
        this.reading.delete(tab);
        opts.importsFinished(tab);
      }
    });
    jobs.set(job, tr => {
      if (tr.before !== doc) return;
      bookmark = bookmark.map(tr.mapping);
      doc = tr.doc;
    });
  }

  constructor(opts: MarkdownEditorOptions) {
    this.editor = new Editor({
      element: opts.element,
      extensions: [
        StarterKit.configure({
          codeBlock: false,
          heading: false,
          paragraph: false,
          link: false,
        }),
        MarkdownLink.configure({ openOnClick: false, autolink: true }),
        PlainHeading,
        PlainParagraph,
        GeminiCodeBlock.configure({
          lowlight,
          defaultLanguage: null,
        }),
        TaskList,
        GeminiTaskItem.configure({ nested: true }),
        Table.configure({ resizable: false, renderWrapper: true }),
        TableRow,
        TableHeader,
        TableCell,
        GeminiImage.configure({ allowBase64: true, inline: true }),
        TextColor,
        TextHighlight,
        InlineMath,
        BlockMath,
        Placeholder.configure({
          placeholder: '开始书写，支持 # 标题、- 列表、- [ ] 待办、``` 代码块...',
        }),
        Markdown.configure({
          markedOptions: { gfm: true, breaks: false },
        }),
        SearchHighlight,
        HeadingFold,
      ],
      content: '',
      contentType: 'markdown',
      editorProps: {
        handleClick: (_view, _pos, event) => {
          const anchor = (event.target as HTMLElement | null)?.closest('a');
          if (anchor && (event.metaKey || event.ctrlKey)) {
            const href = anchor.getAttribute('href');
            if (href) {
              event.preventDefault();
              opts.onOpenLink(href);
              return true;
            }
          }
          return false;
        },
        handleDrop: (view, event, slice) => {
          const imageFiles = Array.from(event.dataTransfer?.files ?? []).filter(f => f.type.startsWith('image/'));
          if (!imageFiles.length && !containsImage(slice)) return false;
          const dropPos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          if (dropPos !== undefined && view.state.doc.resolve(dropPos).parent.type.spec.code) {
            opts.importFailed('code');
            return true;
          }
          if (!imageFiles.length) return false;
          event.preventDefault();
          if (dropPos === undefined) opts.importFailed();
          else this.importImages(opts, imageFiles, dropPos);
          return true;
        },
        handlePaste: (view, event, slice) => {
          const { $from, $to } = view.state.selection;
          const inCodeBlock = $from.parent.type.spec.code || $to.parent.type.spec.code;
          if (inCodeBlock && containsImage(slice)) {
            opts.importFailed('code');
            return true;
          }
          const clipboard = event.clipboardData;
          if (!clipboard) return false;

          const files = Array.from(clipboard.items).filter(i => i.type.startsWith('image/'))
            .map(i => i.getAsFile()).filter((file): file is File => !!file);
          if (files.length) {
            event.preventDefault();
            this.importImages(opts, files);
            return true;
          }

          // Smart Markdown paste outside code blocks.
          const html = clipboard.getData('text/html');
          const text = clipboard.getData('text/plain');
          const hasRichHtml = Boolean(
            html &&
              /<(?:strong|b|em|i|u|s|h[1-6]|ul|ol|li|table|a\s|img\s|pre|blockquote|mark|math)\b|class=["'][^"']*katex|data-type=["'](?:inline|block)-math/i.test(
                html,
              ),
          );
          if (!inCodeBlock && !hasRichHtml && text && looksLikeMarkdown(text)) {
            event.preventDefault();
            this.editor.commands.insertContent(text, { contentType: 'markdown' });
            return true;
          }
          return false;
        },
      },
      onTransaction: ({transaction, appendedTransactions}) => {
        const tab = opts.activeTab();
        if (tab && this.reading.has(tab)) this.mapImages(tab, [transaction, ...appendedTransactions]);
      },
      onUpdate: () => {
        if (!this.suppressUpdate) {
          opts.onUpdate();
        }
      },
      onSelectionUpdate: () => {
        opts.onSelectionUpdate();
      },
    });
  }

  setBaseDir(dir: string | null): void {
    activeImageBaseDir = dir;
  }

  setRemoteHost(hostId: string | null): void {
    activeRemoteHostId = hostId;
  }

  private *remoteImages(): Generator<{ img: HTMLImageElement; path: string; url: URL }> {
    if (!activeRemoteHostId) return;
    for (const img of this.editor.view.dom.querySelectorAll<HTMLImageElement>('.image-node img')) {
      const src = imageSources.get(img)?.url;
      if (!src?.startsWith('remoteimg://')) continue;
      let url: URL;
      try {
        url = new URL(src);
      } catch {
        continue;
      }
      const path = url.searchParams.get('path');
      if (url.searchParams.get('host') === activeRemoteHostId && path?.startsWith('/')) yield { img, path, url };
    }
  }

  refreshImageLocations(): void {
    for (const img of this.editor.view.dom.querySelectorAll<HTMLImageElement>('.image-node img')) {
      const src = imageSources.get(img);
      if (src) setImageSource(img, src.raw);
    }
  }

  remoteImagePaths(): string[] {
    return [...new Set(Array.from(this.remoteImages(), image => image.path))];
  }

  // Change only the node view. Neither the stored link nor the undo/dirty state changes.
  refreshRemoteImages(revisions: Record<string, string>): void {
    for (const { img, path, url } of this.remoteImages()) {
      const rev = revisions[path];
      if (!rev) continue;
      url.searchParams.set('rev', rev);
      // URLComponents on macOS reads '+' as a literal plus, unlike URLSearchParams.
      const next = url.href.replace(/\+/g, '%20');
      if (img.src !== next || (rev !== 'missing' && img.complete && !img.naturalWidth)) img.src = next;
    }
  }

  getMarkdown(): string {
    const { doc } = this.editor.state;
    // Tiptap's serialize() collapses whitespace-only documents to "".
    if (doc.childCount > 1 && doc.content.content.every(n => n.type.name === 'paragraph' && !n.content.size)) {
      return '\n\n'.repeat(doc.childCount - 1);
    }
    return this.editor.getMarkdown();
  }

  getPlainText(): string {
    const { doc } = this.editor.state;
    return doc.textBetween(0, doc.content.size, '\n', ' ');
  }

  getDocJSON(): Record<string, unknown> {
    return this.editor.getJSON() as Record<string, unknown>;
  }

  /** Returns clean print-ready HTML from the rendered editor DOM (strips UI chrome, converts controls to static SVG/text). */
  getExportHTML(): string {
    const clone = this.editor.view.dom.cloneNode(true) as HTMLElement;

    // Strip interactive handles, size badges, copy buttons, fold controls, and search highlights
    clone.querySelectorAll('.image-handle, .image-size-badge, .code-copy-btn, .heading-fold-btn, .heading-fold-pill').forEach((el) => el.remove());
    clone.querySelectorAll('.search-match, .search-match-active').forEach((el) => {
      el.classList.remove('search-match', 'search-match-active');
    });
    clone.querySelectorAll('.is-folded-hidden, .is-folded-heading, .is-foldable-heading').forEach((el) => {
      el.classList.remove('is-folded-hidden', 'is-folded-heading', 'is-foldable-heading');
    });
    clone.querySelectorAll('.is-selected, .is-resizing').forEach((el) => {
      el.classList.remove('is-selected', 'is-resizing');
    });

    // Replace code language <select> with clean static text (hide header if plaintext)
    clone.querySelectorAll<HTMLElement>('.code-card').forEach((card) => {
      const header = card.querySelector('.code-card-header');
      const lang = (card.dataset.lang || '').trim();
      if (!header) return;
      if (!lang || lang === 'plaintext') {
        header.remove();
      } else {
        header.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = lang;
        header.appendChild(span);
      }
    });

    // Replace interactive checkboxes with crisp vector SVGs for reliable PDF rendering
    clone.querySelectorAll<HTMLLIElement>('ul[data-type="taskList"] li').forEach((li) => {
      const label = li.querySelector(':scope > label');
      if (!label) return;
      const checked = li.getAttribute('data-checked') === 'true';
      label.innerHTML = checked
        ? `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect width="16" height="16" rx="4" fill="var(--pdf-accent, #4B2546)"/><path d="M4.2 8.2L6.8 10.8L11.8 5.4" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
        : `<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="1" y="1" width="14" height="14" rx="3.5" stroke="#5F6368" stroke-width="1.5"/></svg>`;
    });

    // Promote leading <th> rows into <thead> and unwrap .tableWrapper so WebKit repeats headers and avoids row splits across PDF pages
    clone.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
      if (!table.querySelector('thead')) {
        const tbody = table.querySelector('tbody');
        if (tbody) {
          const headerRows: HTMLTableRowElement[] = [];
          for (const row of Array.from(tbody.children)) {
            if (row instanceof HTMLTableRowElement && row.querySelector('th') && !row.querySelector('td')) {
              headerRows.push(row);
            } else {
              break;
            }
          }
          if (headerRows.length > 0) {
            const thead = document.createElement('thead');
            for (const row of headerRows) {
              thead.appendChild(row);
            }
            table.insertBefore(thead, tbody);
          }
        }
      }
      const wrapper = table.parentElement;
      if (wrapper && wrapper.classList.contains('tableWrapper')) {
        wrapper.replaceWith(table);
      }
    });

    return clone.innerHTML;
  }

  // Change only the URL. A replace-all would erase the edits preceding the paste.
  updateSavedImages(tab: NoteTab, submitted: string, mounted: boolean, replace: (url: string) => string): boolean {
    const cached = this.tabStates.get(tab);
    const state = mounted ? this.editor.state : cached?.markdown === submitted ? cached.state : undefined;
    if (!state) return false;
    const tr = state.tr.setMeta('addToHistory', false);
    state.doc.descendants((node, pos) => {
      if (node.type.name !== 'image' || !node.attrs.src) return;
      const src = replace(node.attrs.src);
      if (src !== node.attrs.src) tr.setNodeAttribute(pos, 'src', src);
    });
    if (!tr.docChanged) return false;
    const {state: updated, transactions} = state.applyTransaction(tr);
    this.mapImages(tab, transactions);
    this.tabStates.set(tab, { markdown: tab.content, state: updated });
    if (mounted) this.editor.view.updateState(updated);
    return true;
  }

  forgetTab(tab: NoteTab): void { this.tabStates.delete(tab); }

  rememberTab(tab: NoteTab): void {
    this.tabStates.set(tab, { markdown: tab.content, state: this.editor.state });
  }

  loadTab(tab: NoteTab): void {
    closeMathPopover();
    const cached = this.tabStates.get(tab);
    if (cached && cached.markdown === tab.content) {
      // A rapid switch back starts a new typing group. Search belongs to the window.
      const tr = closeHistory(cached.state.tr).setMeta(searchPluginKey, { query: '', activeIndex: 0 });
      this.editor.view.updateState(cached.state.apply(tr));
      // ProseMirror can reuse an identical image node for a tab in another directory.
      this.refreshImageLocations();
      return;
    }

    // A new file, source edit or external reload needs a new history baseline.
    // emitUpdate alone silences callbacks but still records a replace-all step.
    this.tabStates.delete(tab);
    this.suppressUpdate = true;
    try {
      this.editor.view.updateState(EditorState.create({
        schema: this.editor.schema,
        plugins: this.editor.state.plugins,
      }));
      // For an all-newline file the parser only counts separators. Include
      // the initial empty paragraph as well, so every Enter survives reopen.
      const markdown = /^[\r\n]+$/.test(tab.content) ? '\n\n' + tab.content : tab.content;
      this.editor.chain()
        .setMeta('addToHistory', false)
        .setContent(markdown, { contentType: 'markdown', emitUpdate: false })
        .run();
      if (cached) this.restoreFolds(cached.state);
    } finally {
      this.suppressUpdate = false;
    }
  }

  private restoreFolds(previous: EditorState): void {
    const folded = headingFoldPluginKey.getState(previous);
    if (!folded?.size) return;
    const headingBlocks = inspectTopLevelBlocks(previous.doc).filter(
      (b) => b.isHeading && b.level >= 1 && b.level <= 5,
    );
    const indices: number[] = [];
    headingBlocks.forEach((b, idx) => {
      if (folded.has(b.pos)) indices.push(idx);
    });
    const tr = this.editor.state.tr.setMeta(headingFoldPluginKey, {
      type: 'setIndices',
      indices,
    } satisfies HeadingFoldMeta);
    this.editor.view.dispatch(tr);
  }

  focus(): void {
    this.editor.commands.focus();
  }

  extractOutline(): OutlineItem[] {
    const items: OutlineItem[] = [];
    this.editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') {
        const text = node.textContent.trim();
        if (text) {
          items.push({
            id: `h-${pos}`,
            level: Number(node.attrs.level) || 1,
            text,
            pos,
          });
        }
      }
    });
    return items;
  }

  scrollToPos(pos: number): void {
    const clamped = Math.min(Math.max(1, pos + 1), this.editor.state.doc.content.size);
    const unfoldTr = this.editor.state.tr.setMeta(headingFoldPluginKey, {
      type: 'unfoldPos',
      pos,
    } satisfies HeadingFoldMeta);
    this.editor.view.dispatch(unfoldTr);
    this.editor.chain().focus().setTextSelection(clamped).run();
    const domAt = this.editor.view.domAtPos(clamped);
    const el = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  setSearch(query: string, activeIndex: number): { total: number; current: number } {
    const tr = this.editor.state.tr.setMeta(searchPluginKey, { query, activeIndex });
    this.editor.view.dispatch(tr);
    const state = searchPluginKey.getState(this.editor.state);
    if (!state || !state.matches.length) {
      return { total: 0, current: 0 };
    }
    const target = state.matches[state.activeIndex];
    if (target) {
      const unfoldTr = this.editor.state.tr.setMeta(headingFoldPluginKey, {
        type: 'unfoldPos',
        pos: target.from,
      } satisfies HeadingFoldMeta);
      this.editor.view.dispatch(unfoldTr);
      const domAt = this.editor.view.domAtPos(target.from);
      const el = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return { total: state.matches.length, current: state.activeIndex + 1 };
  }

  isInTable(): boolean {
    return this.editor.isActive('table');
  }

  insertTable(): void {
    this.editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
  }

  runTableCommand(cmd: string): void {
    const chain = this.editor.chain().focus();
    switch (cmd) {
      case 'addRowAfter':
        chain.addRowAfter().run();
        break;
      case 'addColumnAfter':
        chain.addColumnAfter().run();
        break;
      case 'deleteRow':
        chain.deleteRow().run();
        break;
      case 'deleteColumn':
        chain.deleteColumn().run();
        break;
      case 'deleteTable':
        chain.deleteTable().run();
        break;
    }
  }

  toggleBold(): void {
    this.editor.chain().focus().toggleBold().run();
  }

  toggleItalic(): void {
    this.editor.chain().focus().toggleItalic().run();
  }

  toggleUnderline(): void {
    this.editor.chain().focus().toggleUnderline().run();
  }

  toggleStrike(): void {
    this.editor.chain().focus().toggleStrike().run();
  }

  toggleTaskList(): void {
    this.editor.chain().focus().toggleTaskList().run();
  }

  setTextColor(color: string | null): void {
    const chain = this.editor.chain().focus();
    if (color) {
      chain.setMark('textColor', { color }).run();
    } else {
      chain.unsetMark('textColor').run();
    }
  }

  setHighlight(color: string | null): void {
    const chain = this.editor.chain().focus();
    if (color) {
      chain.setMark('textHighlight', { color }).run();
    } else {
      chain.unsetMark('textHighlight').run();
    }
  }

  clearFormatting(): void {
    this.editor.chain().focus().unsetAllMarks().run();
  }

  getFormattingState(): FormattingState {
    return {
      bold: this.editor.isActive('bold'),
      italic: this.editor.isActive('italic'),
      underline: this.editor.isActive('underline'),
      strike: this.editor.isActive('strike'),
      textColor: (this.editor.getAttributes('textColor').color as string) || null,
      highlight: (this.editor.getAttributes('textHighlight').color as string) || null,
    };
  }

  /** Capture inline formatting marks and block heading level at the current cursor or selection. */
  captureFormat(): CopiedFormat {
    const { state } = this.editor;
    const { selection, doc } = state;
    const { from, to, empty, $from } = selection;

    let marks = state.storedMarks || $from.marks();
    if (!empty) {
      let found: typeof marks | null = null;
      doc.nodesBetween(from, to, (node) => {
        if (found) return false;
        if (node.isText) {
          found = node.marks;
          return false;
        }
        return true;
      });
      if (found) marks = found;
    } else if (!state.storedMarks && marks.length === 0 && $from.parentOffset === 0 && $from.parent.content.size > 0) {
      const nextPos = Math.min(from + 1, doc.content.size);
      const nextMarks = doc.resolve(nextPos).marks();
      if (nextMarks.length > 0) marks = nextMarks;
    }

    const hasMark = (name: string) => marks.some((m) => m.type.name === name);
    const markAttr = (name: string, key: string): string | null => {
      const m = marks.find((item) => item.type.name === name);
      const val = m?.attrs?.[key];
      return typeof val === 'string' && val ? val : null;
    };

    const parent = $from.parent;
    const isHeading = parent.type.name === 'heading';
    const rawLevel = Number(parent.attrs?.level);
    const headingLevel = isHeading && rawLevel >= 1 && rawLevel <= 6
      ? (rawLevel as 1 | 2 | 3 | 4 | 5 | 6)
      : null;

    return {
      bold: hasMark('bold'),
      italic: hasMark('italic'),
      underline: hasMark('underline'),
      strike: hasMark('strike'),
      code: hasMark('code'),
      textColor: markAttr('textColor', 'color'),
      highlight: markAttr('textHighlight', 'color'),
      blockType: isHeading ? 'heading' : 'paragraph',
      headingLevel,
    };
  }

  /** Apply a captured format atomically in a single undoable transaction. */
  applyFormat(fmt: CopiedFormat): boolean {
    const { state, view } = this.editor;
    const { schema, doc, selection } = state;
    const { from, to, empty, $from, $to } = selection;

    if ($from.parent.type.name === 'codeBlock') {
      return false;
    }

    const paintableMarkNames = ['bold', 'italic', 'underline', 'strike', 'code', 'textColor', 'textHighlight'] as const;
    const marksToAdd = [
      fmt.bold && schema.marks.bold ? schema.marks.bold.create() : null,
      fmt.italic && schema.marks.italic ? schema.marks.italic.create() : null,
      fmt.underline && schema.marks.underline ? schema.marks.underline.create() : null,
      fmt.strike && schema.marks.strike ? schema.marks.strike.create() : null,
      fmt.code && schema.marks.code ? schema.marks.code.create() : null,
      fmt.textColor && schema.marks.textColor ? schema.marks.textColor.create({ color: fmt.textColor }) : null,
      fmt.highlight && schema.marks.textHighlight ? schema.marks.textHighlight.create({ color: fmt.highlight }) : null,
    ].filter((m): m is NonNullable<typeof m> => m !== null);

    const tr = state.tr;

    const applyMarksToRange = (start: number, end: number) => {
      if (end <= start) return;
      for (const name of paintableMarkNames) {
        const markType = schema.marks[name];
        if (markType) tr.removeMark(start, end, markType);
      }
      for (const mark of marksToAdd) {
        tr.addMark(start, end, mark);
      }
    };

    const applyBlockStyleAtPos = (nodePos: number, nodeTypeName: string) => {
      if (nodeTypeName !== 'paragraph' && nodeTypeName !== 'heading') return;
      const $pos = tr.doc.resolve(nodePos);
      if (fmt.blockType === 'heading' && fmt.headingLevel && schema.nodes.heading) {
        if ($pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, schema.nodes.heading)) {
          tr.setNodeMarkup(nodePos, schema.nodes.heading, { level: fmt.headingLevel });
        }
      } else if (fmt.blockType === 'paragraph' && nodeTypeName === 'heading' && schema.nodes.paragraph) {
        if ($pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, schema.nodes.paragraph)) {
          tr.setNodeMarkup(nodePos, schema.nodes.paragraph, {});
        }
      }
    };

    if (!empty) {
      const sameBlock = $from.sameParent($to);
      const parentText = $from.parent.textContent.trim();
      const selectedText = doc.textBetween(from, to, '').trim();
      const coversWholeBlock = !sameBlock || (parentText.length > 0 && selectedText === parentText);

      if (coversWholeBlock) {
        const blockPositions: Array<{ pos: number; name: string }> = [];
        doc.nodesBetween(from, to, (node, pos) => {
          if (node.type.name === 'paragraph' || node.type.name === 'heading') {
            blockPositions.push({ pos, name: node.type.name });
            return false;
          }
          return true;
        });
        for (const blk of blockPositions) {
          applyBlockStyleAtPos(blk.pos, blk.name);
        }
      }

      applyMarksToRange(from, to);
    } else {
      const parent = $from.parent;
      if (parent.type.name !== 'paragraph' && parent.type.name !== 'heading') {
        return false;
      }
      const blockPos = $from.before($from.depth);
      const blockStart = $from.start($from.depth);
      const blockEnd = $from.end($from.depth);

      applyBlockStyleAtPos(blockPos, parent.type.name);
      if (blockEnd > blockStart) {
        applyMarksToRange(blockStart, blockEnd);
      } else {
        tr.setStoredMarks(marksToAdd);
      }
    }

    view.dispatch(tr);
    this.editor.commands.focus();
    return true;
  }
}
