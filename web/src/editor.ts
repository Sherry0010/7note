import { markImport } from './imageReferences';
import { documentTokens, markdown, preserveLineEndings } from './blankParagraphs';
import { translate } from './i18n';
import { Editor, Extension, InputRule, type JSONContent, Mark, type MarkdownRendererHelpers, type MarkdownToken, Node } from '@tiptap/core';
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import Heading from '@tiptap/extension-heading';
import Image from '@tiptap/extension-image';
import Link from '@tiptap/extension-link';
import Paragraph from '@tiptap/extension-paragraph';
import { OrderedList, TaskItem, TaskList } from '@tiptap/extension-list';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import Underline from '@tiptap/extension-underline';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import { Fragment, type Node as DocNode, Slice } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { addRow, isInTable, selectedRect, TableMap } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import { common, createLowlight } from 'lowlight';
import { BlockMath, closeMathPopover, InlineMath } from './math';
import type { CopiedFormat, FormattingState, NoteTab, OutlineItem } from './types';

const lowlight = createLowlight(common);

function inlineAtom(node: JSONContent) {
  return node.type === 'image' || node.type === 'inlineMath';
}

// End Markdown emphasis before a change of HTML wrapper, keeping a shared link open.
function inlineRuns(nodes: JSONContent[]) {
  if (nodes.length < 2) return nodes;
  const htmlMarks = (marks: NonNullable<JSONContent['marks']>) =>
    marks.filter(m => /^(underline|textColor|textHighlight|sup|sub)$/.test(m.type));
  const runs: JSONContent[] = [];
  for (const node of nodes) {
    const left = runs.at(-1)?.marks;
    const right = node.marks;
    if (left && right && left.some(m => /^(bold|italic|strike)$/.test(m.type) && right.some(r => r.type === m.type))
        && JSON.stringify(htmlMarks(left)) !== JSON.stringify(htmlMarks(right))) {
      runs.push({ type: 'text', text: '', marks: left.filter(m => m.type === 'link') });
    }
    runs.push(node);
  }
  return runs;
}

// Keep linked formulas and images in the same span as the surrounding link text.
// Escape only literal dollars, leaving math, code and URLs intact.
function renderInline(node: JSONContent, helpers: MarkdownRendererHelpers): string {
  const children = inlineRuns(node.content ?? []);
  const linked = (n: JSONContent) => inlineAtom(n) && n.marks?.some(mark => mark.type === 'link');
  // A dollar immediately before a digit is a currency boundary for the math parser.
  const useParens = (n: JSONContent, i: number) => n.type === 'inlineMath' && /^\d/.test(children[i + 1]?.text ?? '');
  if (!children.some((n, i) => n.text?.includes('$') || linked(n) || useParens(n, i))) return helpers.renderChildren(children);
  let marker = '\uE000';
  const raw = JSON.stringify(children);
  while (raw.includes(marker)) marker += '\uE001';
  const values = ['\\$'];
  const escaped = children.map((n, i) => {
    const parens = useParens(n, i);
    if (parens || linked(n)) {
      const value = parens ? '\\(' + n.attrs?.latex + '\\)' : helpers.renderChildren([{ ...n, marks: [] }]);
      const index = values.push(value) - 1;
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
      // A backslash-escaped opening bracket at the start of a line starts display math.
      .replace(/^( {0,3})\\\[/gm, '$1&#91;')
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
  parseMarkdown(token, helpers) {
    // Marked accepts up to three leading spaces on a fence. The parent checks
    // raw.startsWith(fence), even when the lexer has already recognized code.
    // Marked already removes fence indentation for backticks, but not tildes.
    const indent = token.raw?.match(/^( {1,3})~{3,}/)?.[1].length;
    const text = indent ? token.text?.replace(new RegExp('^ {1,' + indent + '}', 'gm'), '') : token.text;
    return this.parent!({ ...token, raw: token.raw?.trimStart(), text }, helpers);
  },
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
      const t = (key: string) => translate(document.documentElement.lang === 'en' ? 'en' : 'zh', key);
      select.dataset.i18nTitle = 'code.language';
      select.title = t('code.language');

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
      copyBtn.innerHTML = `${COPY_ICON}<span data-i18n="code.copy">${t('code.copy')}</span>`;

      let currentText = node.textContent;
      let reset: number | undefined;
      copyBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const label = copyBtn.querySelector('span')!;
        window.clearTimeout(reset);
        try {
          await navigator.clipboard.writeText(currentText);
          label.textContent = t('code.copied');
        } catch {
          label.textContent = t('code.failed');
        }
        reset = window.setTimeout(() => { label.textContent = t('code.copy'); }, 1800);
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

// ProseMirror asks for decorations on every selection update. Neither of
// these plugins depends on the cursor once its state has been applied.
function cachedDecorations<T>(key: PluginKey<T>, build: (doc: DocNode, value: T) => DecorationSet) {
  let last: { doc: DocNode; value: T; decorations: DecorationSet } | undefined;
  return (state: EditorState) => {
    const value = key.getState(state);
    if (value === undefined) return DecorationSet.empty;
    if (last?.doc !== state.doc || last.value !== value) {
      last = { doc: state.doc, value, decorations: build(state.doc, value) };
    }
    return last.decorations;
  };
}

export function findText(content: string | DocNode, query: string, index = 0): SearchState {
  const matches: SearchState['matches'] = [];
  if (!query) return { query, matches, activeIndex: 0 };
  // Match on the original text. Case conversion can change UTF-16 offsets.
  const pattern = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), 'giu');
  const scan = (text: string, start: number) => {
    for (const match of text.matchAll(pattern)) {
      const from = start + match.index!;
      matches.push({ from, to: from + match[0].length });
    }
  };
  if (typeof content === 'string') scan(content, 0);
  else {
    // Formatting can split one phrase. Blocks and inline atoms leave a gap.
    let text = '', start = 0;
    content.descendants((node, pos) => {
      if (!node.isText || !node.text) return;
      if (start + text.length !== pos) {
        if (text) scan(text, start);
        start = pos;
        text = '';
      }
      text += node.text;
    });
    if (text) scan(text, start);
  }
  const n = matches.length;
  return { query, matches, activeIndex: n ? ((index % n) + n) % n : 0 };
}

const SearchHighlight = Extension.create({
  name: 'searchHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin<SearchState>({
        key: searchPluginKey,
        state: {
          init: () => findText('', ''),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(searchPluginKey) as { query: string; activeIndex: number } | undefined;
            if (!meta && !(tr.docChanged && prev.query)) return prev;
            const { query, activeIndex } = meta ?? prev;
            return findText(newState.doc, query, activeIndex);
          },
        },
        props: {
          decorations: cachedDecorations(searchPluginKey, (doc, s) => {
            if (!s.matches.length) return DecorationSet.empty;
            const decorations = s.matches.map((m, i) =>
              Decoration.inline(m.from, m.to, {
                class: i === s.activeIndex ? 'search-match-active' : 'search-match',
              }),
            );
            return DecorationSet.create(doc, decorations);
          }),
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

function intersectsFold(blocks: TopBlockInfo[], index: number, from: number, to: number): boolean {
  const start = blocks[index].end;
  return (from === to ? from >= start : to > start) && from < findFoldRangeEnd(blocks, index);
}

function unfoldRange(blocks: TopBlockInfo[], folded: Set<number>, from: number, to = from): Set<number> {
  if (folded.size === 0) return folded;
  let next: Set<number> | undefined;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.pos >= to) break;
    if (!b.foldable || !folded.has(b.pos)) continue;
    if (intersectsFold(blocks, i, from, to)) {
      next ??= new Set(folded);
      next.delete(b.pos);
    }
  }
  return next ?? folded;
}

const HeadingFold = Extension.create({
  name: 'headingFold',
  addProseMirrorPlugins() {
    let index: { doc: DocNode; blocks: TopBlockInfo[] } | undefined;
    const blocksFor = (doc: DocNode) => {
      if (index?.doc !== doc) index = { doc, blocks: inspectTopLevelBlocks(doc) };
      return index.blocks;
    };
    return [
      new Plugin<Set<number>>({
        key: headingFoldPluginKey,
        state: {
          init: () => new Set<number>(),
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(headingFoldPluginKey) as HeadingFoldMeta | undefined;
            if (!meta && !prev.size) return prev;
            if (!tr.docChanged && !meta) {
              if (!tr.selectionSet) return prev;
              const { from, to } = newState.selection;
              return unfoldRange(blocksFor(newState.doc), prev, from, to);
            }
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

            const blocks = blocksFor(newState.doc);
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
              return unfoldRange(blocks, next, meta.pos);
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

            // A selection can span a hidden section with both endpoints visible.
            if (next.size > 0 && (tr.selectionSet || tr.docChanged)) {
              const { from, to } = newState.selection;
              return unfoldRange(blocks, next, from, to);
            }

            return next;
          },
        },
        props: {
          decorations: cachedDecorations(headingFoldPluginKey, (doc, folded) => {
            const blocks = blocksFor(doc);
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
                      const rawPos = view.posAtDOM(headingEl, 0);
                      const $p = view.state.doc.resolve(rawPos);
                      const livePos = $p.depth > 0 ? $p.before(1) : blk.pos;
                      const tr = view.state.tr;
                      if (!isFolded) {
                        const curBlocks = blocksFor(view.state.doc);
                        const { from, to } = view.state.selection;
                        // On collapse-all the outermost matching heading stays visible.
                        const heading = curBlocks.find((b, i) => b.foldable && (e.altKey || b.pos === livePos) &&
                          intersectsFold(curBlocks, i, from, to));
                        if (heading) tr.setSelection(TextSelection.create(tr.doc, heading.end - 1));
                      }
                      const meta: HeadingFoldMeta = e.altKey
                        ? { type: 'toggleAll', fold: !isFolded }
                        : { type: 'toggle', pos: livePos };
                      view.dispatch(tr.setMeta(headingFoldPluginKey, meta));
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

            return DecorationSet.create(doc, decorations);
          }),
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

// A mark cannot survive without text. Keep the entire empty-label link as one
// selectable inline node, including the original escaping, title and whitespace.
const EmptyLink = Node.create({
  name: 'emptyLink',
  inline: true,
  group: 'inline',
  atom: true,
  addAttributes: () => ({ raw: { default: '', rendered: false } }),
  parseHTML() {
    return [{
      tag: 'span[data-empty-link]',
      getAttrs(el) {
        const raw = el.getAttribute('data-empty-link')!;
        const [token] = markdown.Lexer.lexInline(raw);
        return token?.type === 'link' && token.raw === raw && !token.text.trim() ? { raw } : false;
      },
    }];
  },
  renderHTML: ({ node }) => ['span', { 'data-empty-link': node.attrs.raw, title: node.attrs.raw }, '↗'],
  renderText: ({ node }) => node.attrs.raw,
  renderMarkdown: node => node.attrs?.raw ?? '',
});

const MarkdownLink = Link.extend({
  parseMarkdown(token, helpers) {
    if (token.raw && /^\[\s*\]/.test(token.raw)) return helpers.createNode('emptyLink', { raw: token.raw });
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
  if (rawSrc.startsWith('//')) return 'https:' + rawSrc;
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
  // Split before decoding so %3F and %23 remain part of the filename.
  rawSrc = rawSrc.split(/[?#]/, 1)[0];
  if (!rawSrc) return 'about:blank';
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
interface ImageSource {
  raw: string;
  url: string;
  revision?: string;
  retries: number;
  timer?: number;
  retryAfter?: number;
}
const imageSources = new WeakMap<HTMLImageElement, ImageSource>();
const retryDelays = [500, 1500, 4000];
let retryId = 0;

function loadRemoteImage(img: HTMLImageElement, source: ImageSource, retry = false): void {
  window.clearTimeout(source.timer);
  source.timer = undefined;
  source.retryAfter = Date.now() + 30_000;
  const url = new URL(source.url);
  if (retry) {
    // Bypass both WebKit's failed URL and the native checked-revision fast path.
    url.searchParams.delete('rev');
    url.searchParams.set('retry', String(++retryId));
  } else if (source.revision) {
    url.searchParams.set('rev', source.revision);
  }
  // URLComponents reads '+' literally, unlike URLSearchParams.
  img.src = url.href.replace(/\+/g, '%20');
}

function retryRemoteImage(img: HTMLImageElement): void {
  const source = imageSources.get(img);
  if (!source?.url.startsWith('remoteimg://') || source.timer !== undefined ||
      source.revision === 'missing' || source.retries >= retryDelays.length) return;
  const host = new URL(source.url).searchParams.get('host');
  if (!host || host === 'offline' || host !== activeRemoteHostId) return;
  source.timer = window.setTimeout(() => {
    source.timer = undefined;
    if (imageSources.get(img) !== source || host !== activeRemoteHostId ||
        !img.isConnected || img.closest('.hidden') || !img.complete || img.naturalWidth) return;
    source.retries++;
    loadRemoteImage(img, source, true);
  }, retryDelays[source.retries]);
}

function setImageSource(img: HTMLImageElement, raw: string): void {
  const url = resolveDisplayImageSrc(raw, activeImageBaseDir, activeRemoteHostId);
  const previous = imageSources.get(img);
  // Width and alt edits must not reset the revision or a pending retry.
  if (previous?.url === url) {
    previous.raw = raw;
    return;
  }
  window.clearTimeout(previous?.timer);
  imageSources.set(img, { raw, url, retries: 0 });
  if (activeRemoteHostId === 'offline' && url.startsWith('remoteimg://')) img.removeAttribute('src');
  else img.src = url;
}

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

function imageWidth(value: unknown): number | string | null {
  const match = /^(\d*\.?\d+)(px|%|r?em)?$/i.exec(String(value ?? '').trim());
  if (!match) return null;
  const width = Number(match[1]);
  if (!Number.isFinite(width) || width <= 0) return null;
  const unit = match[2]?.toLowerCase();
  return unit && unit !== 'px' ? width + unit : width;
}

function resizeImageTag(tag: string, width: number | string | null) {
  const css = typeof width === 'number' ? width + 'px' : width;
  // Consume whole quoted attributes so a width example inside alt or title is untouched.
  return tag.replace(/\s+([\w:-]+)\s*=\s*(["'])([\s\S]*?)\2/g, (attr, name, _quote, value: string) => {
    if (name.toLowerCase() === 'width') return width ? ' width="' + width + '"' : '';
    if (name.toLowerCase() !== 'style') return attr;
    const style = value.replace(/(^|;)(\s*width\s*:\s*)\d*\.?\d+(?:px|%|r?em)?(?=\s*(?:;|$))/gi,
      (_, start, property) => css ? start + property + css : start);
    if (style === value) return attr;
    return /[^;\s]/.test(style) ? attr.replace(value, () => style) : '';
  });
}

/** Gemini-style 8-direction resizable image node with lossless Markdown/HTML width persistence */
const GeminiImage = (owner: MarkdownEditor) => Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => imageWidth(el.style.width || el.getAttribute('width')),
        renderHTML: (attrs) => {
          const width = imageWidth(attrs.width);
          if (typeof width === 'string' && width.endsWith('em')) return { style: 'width: ' + width };
          return width ? { width: String(width) } : {};
        },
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
    const width = imageWidth(node.attrs?.width);

    let image: string;
    // An HTML image without alt is different from Markdown's explicit empty alt.
    if (width || node.attrs?.alt === null || /\\(?:[\[\]]|$)/.test(alt)) {
      const altPart = alt ? ` alt="${escapeAttr(alt)}"` : '';
      const titlePart = title ? ` title="${escapeAttr(title)}"` : '';
      const size = typeof width === 'string' && width.endsWith('em')
        ? ' style="width: ' + width + '"' : width ? ' width="' + width + '"' : '';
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
      img.addEventListener('error', () => retryRemoteImage(img));

      const badge = document.createElement('span');
      badge.className = 'image-size-badge';

      const applyWidth = (value: unknown) => {
        const width = imageWidth(value);
        // Percentage widths resolve against the paragraph, outside both shrink-to-fit spans.
        const percent = typeof width === 'string' && width.endsWith('%');
        dom.style.width = percent ? width : '';
        frame.style.width = percent ? '100%' : '';
        img.style.width = percent ? '100%' : typeof width === 'number' ? width + 'px' : width ?? '';
      };

      const applyAttrs = (n: typeof node) => {
        setImageSource(img, String(n.attrs.src ?? ''));
        if (n.attrs.alt) img.alt = String(n.attrs.alt);
        else img.removeAttribute('alt');
        if (n.attrs.title) img.title = String(n.attrs.title);
        else img.removeAttribute('title');

        applyWidth(n.attrs.width);
      };

      applyAttrs(node);

      const commitWidth = (width: number | null) => {
        if (typeof getPos !== 'function') return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        const current = editor.state.doc.nodeAt(pos);
        if (current?.type !== node.type || current.attrs.width === width) return;
        editor.chain().setNodeSelection(pos).updateAttributes(this.name, { width }).run();
      };

      const startDrag = (dir: ResizeDir, event: MouseEvent) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        owner.cancelImageResize?.();

        const { doc } = editor.state;
        const originalWidth = dom.style.width || img.style.width;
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

          currentWidth = Math.round(nextWidth);
          if (currentWidth !== Math.round(startWidth)) {
            currentWidth = Math.min(containerWidth, Math.max(80, currentWidth));
          }
          applyWidth(currentWidth);
          updateBadge(currentWidth);
        };

        const cancel = () => {
          owner.cancelImageResize = undefined;
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          window.removeEventListener('blur', cancel);
          frame.classList.remove('is-resizing');
          applyWidth(originalWidth);
        };
        const onUp = () => {
          cancel();
          if (editor.state.doc === doc && currentWidth !== Math.round(startWidth)) commitWidth(currentWidth);
        };

        owner.cancelImageResize = cancel;
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        window.addEventListener('blur', cancel);
      };

      const resetWidth = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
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
          if (frame.classList.contains('is-resizing')) owner.cancelImageResize?.();
          applyAttrs(updatedNode);
          return true;
        },
        destroy() {
          window.clearTimeout(imageSources.get(img)?.timer);
          imageSources.delete(img);
          if (frame.classList.contains('is-resizing')) owner.cancelImageResize?.();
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

function scriptMark(tag: 'sub' | 'sup') {
  const open = '<' + tag + '>', close = '</' + tag + '>';
  return Mark.create({
    name: tag,
    parseHTML: () => [{ tag }],
    renderHTML: () => [tag, 0],
    parseMarkdown: (token, helpers) => helpers.applyMark(tag, helpers.parseInline(token.tokens || [])),
    renderMarkdown: (node, helpers) => open + helpers.renderChildren(node) + close,
    markdownTokenizer: {
      name: tag,
      level: 'inline',
      start: src => src.toLowerCase().indexOf(open),
      tokenize(src, _tokens, lexer) {
        if (src.slice(0, open.length).toLowerCase() !== open) return;
        const end = findBalancedHtmlClose(src, open.length, tag);
        if (end <= open.length) return;
        const text = src.slice(open.length, end);
        return { type: tag, raw: src.slice(0, end + close.length), text, tokens: lexer.inlineTokens(text) };
      },
    },
  });
}

// Older files wrapped HTML in emphasis. Adjacent letters can prevent * after '>' from closing.
const LegacyEmphasis = Extension.create({
  name: 'legacyEmphasis',
  markdownTokenizer: {
    name: 'legacyEmphasis',
    level: 'inline',
    start: src => src.search(/\*|~~/),
    tokenize(src, _tokens, lexer) {
      const open = /^(\*\*?|~~)(?!\s)([^*~<\\\x60\n]*)<(u|span|mark)\b[^>]*>/i.exec(src);
      if (!open) return;
      const [, delimiter, prefix, name] = open;
      const tag = name.toLowerCase();
      const close = findBalancedHtmlClose(src, open[0].length, tag);
      if (close <= open[0].length) return;
      const after = close + tag.length + 3;
      const tail = /^([^*~<\\\x60\n]*)(\*\*?|~~)(?![*~])/.exec(src.slice(after));
      if (!tail || tail[2] !== delimiter || (prefix && tail[1]) || /\s$/.test(tail[1])) return;
      const type = delimiter === '**' ? 'strong' : delimiter === '*' ? 'em' : 'del';
      const raw = src.slice(0, after + tail[0].length);
      const text = raw.slice(delimiter.length, -delimiter.length);
      return { type, raw, text, tokens: lexer.inlineTokens(text) };
    },
  },
});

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

// Let Marked handle decimal-list continuations. It accounts for the whole
// marker and doesn't interpret numbers inside fences as new list items.
// Keep Tiptap's compact nesting and alphabetic/Roman marker support.
const orderedTokenizer = OrderedList.config.markdownTokenizer!;
const MarkdownOrderedList = OrderedList.extend({
  markdownTokenizer: {
    ...orderedTokenizer,
    tokenize(src, tokens, lexer) {
      if (/^\s*\d+[.)](?:\s|$)/.test(src)) {
        for (const [line] of src.matchAll(/^[^\n]+/gm)) {
          if (/^\s*(?:\d+|[a-z]+)[.)](?:\s|$)/i.test(line)) continue;
          if (/^[ \t]/.test(line)) return;
          break;
        }
      }
      return orderedTokenizer.tokenize(src, tokens, lexer);
    },
  },
  parseMarkdown(token, helpers) {
    if (!token.ordered || token.items?.[0]?.text == null) return this.parent!(token, helpers);
    // Marked emits inline tokens inside a text wrapper for tight lists. The
    // ordered-list handler otherwise interprets images and links as plain text.
    const items = token.items.map(item => {
      if (!item.task) return item;
      const blocks = [...(item.tokens ?? [])];
      const marker = blocks[0]?.type === 'checkbox' ? blocks.shift() : undefined;
      const first = blocks[0];
      if (!first?.tokens) return item;
      const inline = [...first.tokens];
      const checkbox = marker ?? inline.shift();
      if (checkbox?.type !== 'checkbox') return item;
      blocks[0] = { ...first, type: 'paragraph', tokens: [{ type: 'text', text: checkbox.raw }, ...inline] };
      return { ...item, tokens: blocks };
    });
    return helpers.createNode('orderedList', { start: token.start }, helpers.parseChildren(items));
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

// The toolbar and Tab at the last cell both use this command.
const MarkdownTable = Table.extend({
  addCommands() {
    return {
      ...this.parent?.(),
      addRowAfter: () => ({ state, dispatch, tr }) => {
        if (!isInTable(state)) return false;
        if (!dispatch) return true;
        const rect = selectedRect(state);
        const { bottom, tableStart } = rect;
        addRow(tr, rect, bottom);
        const table = tr.doc.nodeAt(tableStart - 1)!;
        const map = TableMap.get(table);
        const row = { left: 0, right: map.width, top: bottom, bottom: bottom + 1 };
        for (const pos of map.cellsInRect(row)) {
          const align = table.nodeAt(map.map[map.colCount(pos)])?.attrs.align;
          if (align) tr.setNodeAttribute(tableStart + pos, 'align', align);
        }
        return true;
      },
    };
  },
});

// GFM discards cells beyond the header width before the editor sees them.
function truncatedTable(tokens: MarkdownToken[]): boolean {
  return tokens.some(token => {
    if (token.type === 'table') {
      const lines = token.raw!.split('\n');
      return token.rows.some((row: {text: string}[], i: number) => {
        // Pipes inside code spans and escaped pipes survive in the parsed cell text.
        const raw = lines[i + 2].trim().replace(/^\||\|$/g, '');
        return raw.split('|').length > row.reduce((n, cell) => n + cell.text.split('|').length, 0);
      });
    }
    return (token.items && truncatedTable(token.items)) || (token.nestedTokens && truncatedTable(token.nestedTokens)) ||
      (token.tokens && truncatedTable(token.tokens));
  });
}

function sourceRisk(text: string) {
  if (text.includes('|')) {
    try { if (truncatedTable(documentTokens(text))) return 'table'; }
    catch { return 'markup'; }
  }
  // Keep unedited list continuations and code fences byte-for-byte. Normalized
  // indentation and blank lines can turn a later paragraph into a code block.
  if (/^[ \t>]+(?:\x60{3,}|~{3,})/m.test(text) ||
      (/^[ \t>]*(?:[-*+]|\d+[.)]|[a-z]+[.)])[ \t]+/im.test(text) && /\n[ \t>]*\r?\n[ \t>]+[^\s>]/.test(text))) return 'markup';
  if (/^(?:\uFEFF)?(?:---|\+\+\+)[ \t]*\r?\n|<[a-z!/?]|\]\s*:|\[\^|\[\s*\]\(|(?:^|\n)[ \t>]*(?:\d+[.)][ \t]+)?\[/i.test(text)) return 'markup';
}

function looksLikeMarkdown(text: string): boolean {
  if (text.length < 2) return false;
  return /(^#{1,6}\s|^>\s|^[-*+]\s|^\d+\.\s|^```|^~~~|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]*\]\([^)]+\)|^\|.+\||\$[^\s$][^$\n]*\$|\$\$|\\\(.*\\\)|\\\[[\s\S]*\\\])/m.test(text);
}

// In long documents WebKit's editable selection processing gets slower the
// farther the drag is from the beginning. Keep the same DOM and selection,
// but use WebKit's read-only text tracking for the duration of the press.
function trackTextDrag(dom: HTMLElement) {
  const controller = new AbortController();
  const finish = () => {
    dom.classList.remove('is-selecting-text');
    controller.abort();
  };
  for (const type of ['mouseup', 'mousedown', 'pointercancel', 'dragstart', 'keydown', 'blur']) {
    window.addEventListener(type, finish, { capture: true, signal: controller.signal });
  }
  dom.classList.add('is-selecting-text');
}

export interface MarkdownEditorOptions {
  element: HTMLElement;
  useNativeTextSelection: () => boolean;
  unsafeEdit: () => void;
  pasteSource: (source: string, caret: number) => void;
  onUpdate: () => void;
  onSelectionUpdate: () => void;
  onOpenLink: (url: string) => void;
  activeTab: () => NoteTab | undefined;
  importsFinished: (tab: NoteTab) => void;
  importFailed: (reason?: 'code' | 'mixed') => void;
  imported: (tab: NoteTab, markdown: string) => void;
}

// Apply only the visible edit. A Markdown parser may omit comments, definitions
// and HTML or reinterpret front matter. Never replace those gaps with its output.
function patchSource(source: string, before: string, after: string, matches: (text: string) => boolean) {
  if (before === after) return matches(source) ? source : undefined;
  let start = 0, end = before.length, next = after.length;
  while (start < end && before[start] === after[start]) ++start;
  while (end > start && next > start && before[end - 1] === after[next - 1]) { --end; --next; }
  const removed = before.slice(start, end);
  const cr: number[] = [];
  const text = source.replace(/\r\n/g, (_, i) => { cr.push(i - cr.length); return '\n'; });
  const inserted = after.slice(start, next).replace(/\n/g, cr.length ? '\r\n' : '\n');
  const offset = (at: number) => at + cr.filter(i => i < at).length;
  const positions = new Set<number>();
  const validate = (at: number) => {
    const candidate = source.slice(0, offset(at)) + inserted + source.slice(offset(at + removed.length));
    return matches(candidate) ? candidate : undefined;
  };
  if (text.startsWith(before.slice(0, end))) positions.add(start);
  if (text.endsWith(before.slice(start))) positions.add(text.length - before.length + start);
  for (const at of positions) {
    const candidate = validate(at);
    if (candidate !== undefined) return candidate;
  }
  // Tiptap adds a writable empty paragraph after a final non-paragraph block.
  if (start === before.length && before.endsWith('\n\n')) {
    const newline = cr.length ? '\r\n' : '\n';
    const appended = source + newline.repeat(source.endsWith('\n') ? 1 : 2) + inserted;
    if (matches(appended)) return appended;
  }
  // Old *<u>text</u>* and new <u>*text*</u> have different neighbors on both sides.
  for (const size of [64, 16, 1, 0]) {
    if (!size && (!removed || !/[*~]/.test(before[start - 1]) || !/[*~]/.test(before[end]))) break;
    const left = before.slice(Math.max(0, start - size), start);
    const right = before.slice(end, end + size);
    for (const [anchor, shift] of [[left + removed + right, left.length],
      [left + removed, left.length], [removed + right, 0]] as const) {
      if (!anchor) continue;
      const first = text.indexOf(anchor);
      if (first < 0) continue;
      const last = text.lastIndexOf(anchor);
      let found = first;
      // Match the occurrence being edited, including the middle of repeated paragraphs.
      for (let i = before.indexOf(anchor); found < last && i < start - shift; i = before.indexOf(anchor, i + 1)) {
        found = text.indexOf(anchor, found + 1);
      }
      for (const at of [found + shift, first + shift, last + shift]) {
        if (positions.has(at)) continue;
        positions.add(at);
        const candidate = validate(at);
        if (candidate !== undefined) return candidate;
      }
    }
  }
}

// A copied image may be an editor fragment with no clipboard file or plain text.
function countImages(slice?: Slice): number {
  let count = 0;
  slice?.content.descendants(node => {
    if (node.type.name === 'image') count++;
  });
  return count;
}

export class MarkdownEditor {
  readonly editor: Editor;
  cancelImageResize?: () => void;
  // Keep one mounted view, but never share its document, selection or undo stacks.
  private readonly tabStates = new WeakMap<NoteTab, { markdown: string; state: EditorState }>();
  private readonly loaded = new WeakMap<NoteTab, { doc: DocNode; source: string }>();
  private readonly originals = new WeakMap<DocNode, { source: string; rendered: string }>();
  private suppressUpdate = false;
  private readonly reading = new WeakMap<NoteTab, Map<Promise<boolean>, (tr: Transaction) => void>>();

  pendingImages(tab: NoteTab) { return [...(this.reading.get(tab)?.keys() ?? [])]; }

  // Also map pending selections through background edits and saved image URL updates.
  private mapImages(tab: NoteTab, transactions: readonly Transaction[]) {
    const jobs = this.reading.get(tab);
    if (jobs?.size) for (const tr of transactions) for (const track of jobs.values()) track(tr);
  }

  private importImages(opts: MarkdownEditorOptions, files: File[], insertion?: number | Slice) {
    const tab = opts.activeTab();
    if (!tab || tab.awaitingRemote) return;
    let { doc } = this.editor.state;
    const initial = typeof insertion === 'number' ? TextSelection.near(doc.resolve(insertion)) : this.editor.state.selection;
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
      const image = (i: number, original?: DocNode) => state.schema.nodes.image.create({
        ...original?.attrs, src: markImport(tab, urls[i]), alt: original?.attrs.alt ?? files[i].name,
      }, null, original?.marks);
      if (insertion instanceof Slice) {
        // Keep the parsed text, marks and nested blocks in the same undo step.
        let index = 0;
        const fill = (content: Fragment): Fragment => Fragment.fromArray(content.content.map(node => {
          if (node.type.name === 'image') return image(index++, node);
          return node.isLeaf ? node : node.copy(fill(node.content));
        }));
        tr.replaceSelection(new Slice(fill(insertion.content), insertion.openStart, insertion.openEnd));
        if (!tr.docChanged) throw Error('image insertion failed');
      } else {
        for (const i of urls.keys()) {
          const steps = tr.steps.length;
          tr.replaceSelectionWith(image(i));
          if (tr.steps.length === steps) throw Error('image insertion failed');
        }
      }
      if (!target.eq(state.selection) && typeof insertion !== 'number') {
        tr.setSelection(state.selection.map(tr.doc, tr.mapping));
      }
      if (active) {
        this.editor.view.dispatch(tr);
        if (this.editor.state.doc === state.doc) return false;
      } else {
        const {state: updated, transactions} = state.applyTransaction(tr);
        this.mapImages(tab, transactions);
        if (!transactions.includes(tr)) throw Error('image insertion rejected');
        const markdown = this.getMarkdown(tab, updated.doc);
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
        Extension.create({
          name: 'preserveSource',
          addProseMirrorPlugins: () => [new Plugin({
            filterTransaction: tr => {
              if (!tr.docChanged || this.suppressUpdate || tr.getMeta('savedImages')) return true;
              const original = this.originals.get(tr.before);
              if (!original) return true;
              const manager = this.editor.markdown!;
              const rendered = manager.serialize(tr.doc.toJSON());
              const source = this.applySourceEdit(original.source, original.rendered, rendered, tr);
              if (source === undefined) {
                if (this.editor.state.doc === tr.before) opts.unsafeEdit();
                return false;
              }
              this.originals.set(tr.doc, {source, rendered});
              return true;
            },
          })],
        }),
        // Serialize HTML outside Markdown emphasis so ** stays next to the marked text.
        Underline,
        TextColor,
        TextHighlight,
        scriptMark('sub'),
        scriptMark('sup'),
        LegacyEmphasis,
        StarterKit.configure({
          codeBlock: false,
          orderedList: false,
          heading: false,
          paragraph: false,
          link: false,
          underline: false,
        }),
        MarkdownLink.configure({ openOnClick: false, autolink: true }),
        EmptyLink,
        MarkdownOrderedList,
        PlainHeading,
        PlainParagraph,
        GeminiCodeBlock.configure({
          lowlight,
          defaultLanguage: null,
        }),
        TaskList,
        GeminiTaskItem.configure({ nested: true }),
        MarkdownTable.configure({ resizable: false, renderWrapper: true }),
        TableRow,
        TableHeader,
        TableCell,
        GeminiImage(this).configure({ allowBase64: true, inline: true }),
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
        handleDOMEvents: {
          mousedown: (view, event) => {
            // Let WebKit track ordinary text drags and sync through selectionchange.
            // Returning true skips ProseMirror's per-move hit tests without cancelling
            // the browser's default selection. Keep editor-specific gestures in PM.
            if (!opts.useNativeTextSelection() || view.composing || event.button !== 0 ||
                event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
            const target = event.target;
            if (!(target instanceof HTMLElement) || !target.isContentEditable ||
                !target.closest('p, h1, h2, h3, h4, h5, h6') ||
                target.closest('table, a, button, input, label, [draggable="true"]')) return false;

            // PM can mistake a click at document start for WebKit resetting the
            // caret on focus. Let PM place that caret itself.
            if (view.dom.firstElementChild?.contains(target)) {
              const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
              if (!hit || hit.pos <= TextSelection.atStart(view.state.doc).from) return false;
            }
            if (event.detail === 1 && view.hasFocus()) trackTextDrag(view.dom);
            return true;
          },
        },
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
          if (!imageFiles.length && !countImages(slice)) return false;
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
          const clipboard = event.clipboardData;
          const files = Array.from(clipboard?.items ?? []).filter(i => i.type.startsWith('image/'))
            .map(i => i.getAsFile()).filter((file): file is File => !!file);
          if (inCodeBlock && (files.length || countImages(slice))) {
            opts.importFailed('code');
            return true;
          }
          if (!clipboard) return false;

          if (files.length) {
            event.preventDefault();
            const images = countImages(slice);
            // File-only clipboards can include filenames or object replacement characters.
            const text = !images && slice?.content.textBetween(0, slice.content.size, '\n').replaceAll('\uFFFC', '').trim();
            if (images ? images !== files.length : text && text !== files.map(f => f.name).join('\n')) {
              opts.importFailed('mixed');
            } else {
              this.importImages(opts, files, images ? slice : undefined);
            }
            return true;
          }

          // Smart Markdown paste outside code blocks.
          const html = clipboard.getData('text/html');
          const text = clipboard.getData('text/plain');
          const hasRichHtml = Boolean(
            html &&
              /<(?:strong|b|em|i|u|s|sub|sup|h[1-6]|ul|ol|li|table|a\s|img\s|pre|blockquote|mark|math)\b|class=["'][^"']*katex|data-type=["'](?:inline|block)-math/i.test(
                html,
              ),
          );
          if (!inCodeBlock && !hasRichHtml && sourceRisk(text)) {
            const manager = this.editor.markdown!;
            let lossless = false;
            try { lossless = manager.serialize(manager.parse(text)) === text; } catch { /* Keep the original text. */ }
            // A bare HTML fragment pasted as plain text would otherwise insert literal tags.
            if (!lossless || (/<su[bp]>/i.test(text) && !looksLikeMarkdown(text))) {
              event.preventDefault();
              const tab = opts.activeTab();
              if (tab && !tab.awaitingRemote) this.pasteOriginal(tab.content, text, opts);
              return true;
            }
          }
          if (!inCodeBlock && !hasRichHtml && text && looksLikeMarkdown(text)) {
            event.preventDefault();
            const blocks = this.editor.markdown!.parse(text).content ?? [];
            const inline = blocks.length === 1 && blocks[0].type === 'paragraph' && !text.includes('\n');
            this.editor.commands.insertContent(inline ? blocks[0].content ?? [] : blocks);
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

  private *remoteImages(): Generator<{ img: HTMLImageElement; path: string; source: ImageSource }> {
    if (!activeRemoteHostId || activeRemoteHostId === 'offline') return;
    for (const img of this.editor.view.dom.querySelectorAll<HTMLImageElement>('.image-node img')) {
      const source = imageSources.get(img);
      if (!source?.url.startsWith('remoteimg://')) continue;
      const url = new URL(source.url);
      const path = url.searchParams.get('path');
      if (url.searchParams.get('host') === activeRemoteHostId && path?.startsWith('/')) yield { img, path, source };
    }
  }

  refreshImageLocations(): void {
    for (const img of this.editor.view.dom.querySelectorAll<HTMLImageElement>('.image-node img')) {
      const src = imageSources.get(img);
      if (src) setImageSource(img, src.raw);
    }
    this.retryFailedImages();
  }

  retryFailedImages(): void {
    for (const {img, source} of this.remoteImages()) {
      if (!img.complete || img.naturalWidth) continue;
      source.retries = 0;
      loadRemoteImage(img, source, true);
    }
  }

  remoteImagePaths(): string[] {
    return [...new Set(Array.from(this.remoteImages(), image => image.path))];
  }

  // Change only the node view. Neither the stored link nor the undo/dirty state changes.
  refreshRemoteImages(revisions: Record<string, string>): void {
    for (const { img, path, source } of this.remoteImages()) {
      const rev = revisions[path];
      // A reconnect also starts a version check. Don't cancel an in-flight
      // read to fetch the same file a second time. The next poll revalidates it.
      if (!rev || !img.complete) continue;
      if (source.revision === rev) {
        // A long interruption may outlast the quick retries without changing
        // the file. Only retry on a successful poll, at most once per 30s.
        if (rev !== 'missing' && !img.naturalWidth && source.timer === undefined &&
            source.retryAfter !== undefined && Date.now() >= source.retryAfter) {
          loadRemoteImage(img, source, true);
        }
        continue;
      }
      source.revision = rev;
      source.retries = 0;
      loadRemoteImage(img, source);
    }
  }

  private applySourceEdit(source: string, before: string, after: string, tr: Transaction) {
    const { doc } = tr;
    const matches = (candidate: string) => {
      try {
        const parsed = this.editor.schema.nodeFromJSON(this.editor.markdown!.parse(candidate));
        return parsed.eq(doc) || (parsed.lastChild?.type.name !== 'paragraph' &&
          doc.lastChild?.type.name === 'paragraph' && !doc.lastChild.content.size &&
          parsed.eq(doc.cut(0, doc.content.size - doc.lastChild.nodeSize)));
      } catch { return false; }
    };
    // A pixel resize can switch between style and width. Patch the entire size, never just its digits.
    if (/<img\b/i.test(source)) {
      const pos = tr.before.content.findDiffStart(doc.content);
      const old = pos === null ? null : tr.before.nodeAt(pos);
      const next = pos === null ? null : doc.nodeAt(pos);
      if (old?.type.name === 'image' && next?.type === old.type && old.attrs.width !== next.attrs.width) {
        for (const tag of source.matchAll(/<img\b(?:[^<>'"]|"[^"]*"|'[^']*')*>/gi)) {
          const resized = resizeImageTag(tag[0], imageWidth(next.attrs.width));
          if (resized === tag[0]) continue;
          const candidate = source.slice(0, tag.index) + resized + source.slice(tag.index + tag[0].length);
          if (matches(candidate)) return candidate;
        }
      }
    }
    // Moving the first bracket away from column zero changes its escape, not the user's text.
    if (before.includes('&#91;') || after.includes('&#91;')) {
      const literal = (text: string) => text.replace(/&#91;|\\\[/g, '[').replace(/\\\]/g, ']');
      const raw = patchSource(source, literal(before), literal(after), matches);
      if (raw !== undefined) return raw;
    }
    const result = patchSource(source, before, after, matches);
    if (result !== undefined || !source.includes('<img ')) return result;
    // Removing the last width attribute can also change the generated tag's closing syntax.
    const html = (text: string) => text.replace(/(<img [^>]+) \/>/g, '$1>');
    return patchSource(source, html(before), html(after), matches);
  }

  private pasteOriginal(source: string, text: string, opts: MarkdownEditorOptions) {
    if (!source) return opts.pasteSource(text, text.length);
    // Locate the rendered selection in the original without dispatching a provisional edit.
    let marker = '\uE000';
    while (source.includes(marker)) marker += '\uE001';
    const { doc, tr } = this.editor.state;
    tr.insertText(marker);
    const manager = this.editor.markdown!;
    const mapped = this.applySourceEdit(source, manager.serialize(doc.toJSON()), manager.serialize(tr.doc.toJSON()), tr);
    if (!mapped || !mapped.includes(marker)) return opts.unsafeEdit();
    const at = mapped.indexOf(marker);
    opts.pasteSource(mapped.slice(0, at) + text + mapped.slice(at + marker.length), at + text.length);
  }

  private preserveSource(doc: DocNode, source: string) {
    const risk = sourceRisk(source);
    if (!risk) return;
    const rendered = this.editor.markdown!.serialize(doc.toJSON());
    if (rendered !== source) this.originals.set(doc, {source, rendered});
    return risk;
  }

  getMarkdown(tab: NoteTab, doc = this.editor.state.doc): string {
    const initial = this.loaded.get(tab);
    if (initial?.doc.eq(doc)) return initial.source;
    const original = this.originals.get(doc);
    if (original) return original.source;
    // Tiptap's serialize() collapses whitespace-only documents to "".
    if (doc.childCount > 1 && doc.content.content.every(n => n.type.name === 'paragraph' && !n.content.size)) {
      return preserveLineEndings('\n\n'.repeat(doc.childCount - 1), tab.content);
    }
    let text = this.editor.markdown!.serialize(doc.toJSON());
    // A single final newline belongs to the file, not an empty paragraph.
    if (text && !text.endsWith('\n') && initial && /[^\r\n]\r?\n$/.test(initial.source)) text += '\n';
    return preserveLineEndings(text, tab.content);
  }

  getPlainText(source?: string): string {
    let { doc } = this.editor.state;
    if (source !== undefined) {
      try { doc = this.editor.schema.nodeFromJSON(this.editor.markdown!.parse(source)); }
      catch { return source; }
    }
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
    const tr = state.tr.setMeta('addToHistory', false).setMeta('savedImages', true);
    state.doc.descendants((node, pos) => {
      if (node.type.name !== 'image' || !node.attrs.src) return;
      const src = replace(node.attrs.src);
      if (src !== node.attrs.src) tr.setNodeAttribute(pos, 'src', src);
    });
    if (!tr.docChanged) return false;
    const {state: updated, transactions} = state.applyTransaction(tr);
    this.mapImages(tab, transactions);
    this.preserveSource(updated.doc, tab.content);
    this.tabStates.set(tab, { markdown: tab.content, state: updated });
    if (mounted) this.editor.view.updateState(updated);
    return true;
  }

  forgetTab(tab: NoteTab): void { this.tabStates.delete(tab); }

  rememberTab(tab: NoteTab): void {
    this.tabStates.set(tab, { markdown: tab.content, state: this.editor.state });
  }

  loadTab(tab: NoteTab) {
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
      this.loaded.set(tab, { doc: this.editor.state.doc, source: tab.content });
      const risk = this.preserveSource(this.editor.state.doc, tab.content);
      if (cached) this.restoreFolds(cached.state);
      return risk;
    } finally {
      this.suppressUpdate = false;
    }
  }

  private restoreFolds(previous: EditorState): void {
    const folded = headingFoldPluginKey.getState(previous);
    if (!folded?.size) return;
    const headings = (doc: DocNode) => inspectTopLevelBlocks(doc)
      .filter(b => b.isHeading && b.level >= 1 && b.level <= 5)
      .map(b => ({ pos: b.pos, key: JSON.stringify(doc.nodeAt(b.pos)!.toJSON()) }));
    const before = headings(previous.doc), after = headings(this.editor.state.doc);
    const indices: number[] = [];
    // A source edit can insert or remove headings. Never hide an ambiguous section.
    for (const { pos, key } of before) {
      if (!folded.has(pos) || before.filter(b => b.key === key).length !== 1) continue;
      const index = after.findIndex(b => b.key === key);
      if (index >= 0 && !after.some((b, i) => i !== index && b.key === key)) indices.push(index);
    }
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
        const text = node.textBetween(0, node.content.size, '', leaf =>
          leaf.type.name === 'inlineMath' ? '$' + leaf.attrs.latex + '$' : '').trim();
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

  get search(): SearchState {
    return searchPluginKey.getState(this.editor.state)!;
  }

  setSearch(query: string, activeIndex: number): SearchState {
    const tr = this.editor.state.tr.setMeta(searchPluginKey, { query, activeIndex });
    this.editor.view.dispatch(tr);
    const state = this.search;
    const target = state.matches[state.activeIndex];
    if (target) {
      const unfoldTr = this.editor.state.tr.setMeta(headingFoldPluginKey, {
        type: 'unfoldPos',
        pos: target.from,
      } satisfies HeadingFoldMeta);
      this.editor.view.dispatch(unfoldTr);
      this.editor.view.dom.querySelector('.search-match-active')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return state;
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
