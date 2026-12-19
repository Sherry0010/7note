import type { MarkdownToken } from '@tiptap/core';
import { markdown } from './blankParagraphs';
import type { NoteTab } from './types';

// Offsets use UTF-16 in both JS and NSString. Never search/replace a URL in prose.
export interface ImageReference {
  start: number;
  end: number;
  src: string;
  raw: string;
  reference?: boolean;
  title?: string;
  sourceDirectory?: string;
  imported?: string;
}
export interface OrganizeOptions {
  directory: string;
  sourceDirectory?: string;
  move: boolean;
  links?: string[];
  preview: Record<string, string>;
  backup?: { content: string; name: string; limits: { days: number; count: number; mb: number } };
}

// An opaque mime parameter distinguishes two identical data URIs when only one
// came from a paste/drop. Only IDs owned by the tab can trigger an import.
export function markImport(tab: NoteTab, uri: string): string {
  if (tab.remote || !/^data:image\/[\w.+-]+;base64,/i.test(uri)) return uri;
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  (tab.imports ??= []).push(id);
  return uri.replace(';base64,', ';7note=' + id + ';base64,');
}

// A copied pending image carries its own ID, even across windows. Never adopt
// an embedded URI that was already present when this note was opened.
export function adoptImports(tab: NoteTab): void {
  if (!tab.content.includes(';7note=')) return;
  for (const [, id] of tab.content.matchAll(/data:image\/[\w.+-]+;7note=([a-f0-9]{32});base64,/gi)) {
    if (!tab.imports?.includes(id) && !tab.savedContent.includes(';7note=' + id + ';base64,')) {
      (tab.imports ??= []).push(id);
    }
  }
}

// Undo can bring back a pending paste after an unrelated save. Persist only live IDs.
export function activeImports(tab: NoteTab): string[] | undefined {
  if (!tab.imports?.length || !tab.content.includes(';7note=')) return;
  const ids = new Set(Array.from(tab.content.matchAll(/;7note=([a-f0-9]+)(?=;base64,)/gi), match => match[1]));
  return tab.imports.filter(id => ids.has(id));
}

export function portableText(text: string, imports?: string[]): string {
  if (!imports?.length) return text;
  return text.replace(/;7note=([a-f0-9]+)(?=;base64,)/gi, (full, id) => imports.includes(id) ? '' : full);
}

// Strip internal paste identifiers even from URLs subsequently moved into
// code examples. Keep the bridge's UTF-16 ranges in the submitted text.
export function saveImages(text: string, tab: NoteTab, all: boolean, saveAs: boolean) {
  const images = saveAs ? [] : imageReferences(text, tab.imports, all ? 'organize' : 'new');
  if (all && tab.imageOrigins) {
    for (const image of images) {
      const origin = Object.hasOwn(tab.imageOrigins, image.src) ? tab.imageOrigins[image.src] : undefined;
      if (origin !== tab.imageSourceDirectory) image.sourceDirectory = origin ?? tab.filePath?.slice(0, tab.filePath.lastIndexOf('/')) ?? '/';
    }
  }
  const imported: string[] = [];
  if (!tab.imports?.length) return { images, content: text, imported };
  let last = 0, content = '';
  for (const ref of images) {
    imported.push(ref.imported ?? ref.raw);
    delete ref.imported;
    content += portableText(text.slice(last, ref.start), tab.imports);
    last = ref.end;
    ref.start = content.length;
    ref.raw = portableText(ref.raw, tab.imports);
    content += ref.raw;
    ref.end = content.length;
  }
  return { images, imported, content: content + portableText(text.slice(last), tab.imports) };
}

// Marked can split a raw-text element across several inline tokens. Consume
// complete tags (including quoted attributes) before looking at the next '<'.
function scanHtml(raw: string, excluded: string[], image: (start: number, rawSrc: string, src: string) => void,
                  links?: Set<string>) {
  const tag = /<(\/?)([a-z][\w:.-]*)(?=[\s/>])(?:[^<>'"]|"[^"]*"|'[^']*')*>/iy;
  const attr = /\s+([^\s=/>"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>\x60]+)))?/y;
  for (let i = raw.indexOf('<'); i !== -1; i = raw.indexOf('<', i)) {
    if (raw.startsWith('<!--', i)) {
      const end = raw.indexOf('-->', i + 4);
      if (end < 0) return;
      i = end + 3;
      continue;
    }
    tag.lastIndex = i;
    const match = tag.exec(raw);
    if (!match) {
      if (/^<[a-z/!?]/i.test(raw.slice(i, i + 2))) return;
      i++;
      continue;
    }
    i = tag.lastIndex;
    const name = match[2].toLowerCase();
    if (match[1]) {
      if (excluded.at(-1) === name) excluded.pop();
      continue;
    }
    if (/^(pre|code|script|style|textarea|title|template|xmp|noscript|iframe)$/.test(name)) {
      if (!excluded.length || /^(pre|code|template)$/.test(excluded.at(-1)!)) excluded.push(name);
      continue;
    }
    if (excluded.length || (name !== 'img' && !(name === 'a' && links))) continue;
    const element = document.createElement('template');
    element.innerHTML = match[0];
    if (name === 'a') {
      const href = element.content.firstElementChild?.getAttribute('href');
      if (href) links?.add(href);
      continue;
    }
    const src = element.content.firstElementChild?.getAttribute('src');
    if (!src) continue;
    attr.lastIndex = 4;
    let field;
    while ((field = attr.exec(match[0]))) {
      if (field[1].toLowerCase() !== 'src') continue;
      const value = field[2] ?? field[3] ?? field[4];
      if (value) image(match.index + attr.lastIndex - value.length - (field[4] === undefined ? 1 : 0), value, src);
      break;
    }
  }
}

// Use plain GFM, independent of Tiptap's list tokenizers and our offset mapping.
// Active links can share an image's definition. Unused definitions are harmless.
export function verifyImagePaths(text: string, paths: string[]): string[] | undefined {
  const links = new Set<string>(), images: string[] = [], excluded: string[] = [];
  markdown.walkTokens(new markdown.Lexer({ gfm: true }).lex(text), token => {
    if (token.type === 'html') scanHtml(token.raw, excluded, (_, __, src) => images.push(src), links);
    if (excluded.length) return;
    if (token.type === 'link') links.add(token.href);
    if (token.type === 'image') images.push(token.href);
  });
  if (images.length === paths.length && images.every((src, i) => src === paths[i])) return [...links];
}

export function imageReferences(text: string, imports?: string[], mode: 'preview' | 'organize' | 'new' | 'snapshot' = 'preview'): ImageReference[] {
  const onlyNew = mode === 'new';
  if (onlyNew && (!imports?.length || !text.includes(';7note='))) return [];
  const result: ImageReference[] = [];
  const used = new Set<string>();
  const definitions = new Map<ImageReference, string>();
  const lexer = new markdown.Lexer();
  const excluded: string[] = [];
  const cr: number[] = [];
  const source = text.replace(/\r\n?/g, (match, i) => {
    if (match.length === 2) cr.push(i - cr.length);
    return '\n';
  });
  let removed = 0;
  function offset(i: number) {
    while (removed < cr.length && cr[removed] < i) removed++;
    return i + removed;
  }
  function uncertain() {
    if (mode !== 'preview') throw Error('无法确定图片引用位置，请检查 Markdown 格式后重试');
  }

  // Follow the same lexer as the editor so fenced/inline code, escaped images,
  // link labels, and definitions are never interpreted as files by a regex.
  function scan(tokens: MarkdownToken[], from: number, limit: number, input = source, project = offset): number {
    function add(i: number, j: number, href: string, attrs: Partial<ImageReference>) {
      if (mode === 'snapshot' && !/^data:image\//i.test(href.replace(/[\t\r\n]/g, '').trimStart())) return;
      const src = portableText(href, imports);
      if (!src || (onlyNew && src === href)) return;
      const start = project(i), end = project(j);
      if (start < 0 || end < start) return uncertain();
      const raw = text.slice(start, end);
      if (raw.replace(/\r\n?/g, '\n') !== input.slice(i, j)) return uncertain();
      result.push({ start, end, src, raw, imported: src !== href ? href : undefined, ...attrs });
    }

    let cursor = from;
    for (const token of tokens) {
      if (token.type === 'checkbox') continue; // Already stripped from the list item's text.
      const raw = token.raw ?? '';
      const pos = input.indexOf(raw, cursor);
      const end = pos + raw.length;
      if (pos < 0 || end > limit || (pos > cursor && /!\[|<img\b/i.test(input.slice(cursor, pos)))) {
        // Do not let a later identical URL match inside a skipped code example.
        if (/!\[|<img\b/i.test(input.slice(cursor, limit))) uncertain();
        return limit;
      }
      if (token.type === 'image') {
        // The nested tokens are the alt label, never a separate image.
        if (excluded.length || typeof token.href !== 'string') { cursor = end; continue; }
        // A closing bracket inside a code span is part of the label.
        const {link, reflink, nolink} = markdown.Lexer.rules.inline.gfm;
        const match = link.exec(raw) ?? reflink.exec(raw) ?? nolink.exec(raw);
        if (!match) { uncertain(); return limit; }
        const altEnd = match[1].length + 3;
        if (raw[altEnd] !== '(') {
          if (mode === 'snapshot') {
            const label = match[2] || match[1];
            used.add(label.toLowerCase().replace(/\s+/g, ' '));
          } else {
            // Organize only this image, leaving a shared link definition intact.
            add(pos + altEnd, end, token.href, { reference: true, title: token.title || '' });
          }
        } else {
          let i = altEnd + 1;
          while (/\s/.test(raw[i])) ++i;
          const angle = raw[i] === '<';
          if (angle) ++i;
          let j = i, depth = 0;
          for (; j < raw.length; ++j) {
            if (raw[j] === '\\') { ++j; continue; }
            if (angle) { if (raw[j] === '>') break; }
            else if (raw[j] === '(') ++depth;
            else if (raw[j] === ')') {
              if (!depth) break;
              depth--;
            }
            else if (/\s/.test(raw[j])) break;
          }
          add(pos + i, pos + j, token.href, {});
        }
      } else if (mode === 'snapshot' && token.type === 'def' && /^data:image\//i.test(token.href)) {
        // A reference image stores its bytes in the definition, not the label.
        const i = raw.indexOf(token.href, raw.indexOf(']:') + 2);
        if (i < 0) { uncertain(); return limit; }
        add(pos + i, pos + i + token.href.length, token.href, {});
        definitions.set(result[result.length - 1], token.tag);
      } else if (token.type === 'html') {
        scanHtml(raw, excluded, (start, value, src) => add(pos + start, pos + start + value.length, src, {}));
      } else if (token.type === 'list' && token.ordered && token.items?.[0]?.text == null) {
        // Tiptap splits ordered items before it knows later definitions, and
        // omits nested items from their parent's raw span. Re-lex the full list.
        const list = new markdown.Lexer({ gfm: true });
        list.tokens.links = lexer.tokens.links;
        scan(list.lex(raw), pos, end, input, project);
      } else if (token.type === 'blockquote' || token.type === 'list_item' || token.type === 'taskList' ||
                 (token.type === 'text' && token.tokens?.length && token.text !== raw)) {
        // Marked strips a different prefix on each line. Match children in its
        // own text, then map their ordered UTF-16 offsets through each parent.
        let children = token.tokens ?? [];
        let body = token.text ?? '';
        if (token.type === 'list_item' && token.task) {
          body = children.map(t => t.raw).join('');
        } else if (token.type === 'taskList') {
          // Tiptap's taskItem.raw is empty. Reconstruct the stripped lines from
          // each inline paragraph and its dedented blocks in source order.
          children = [];
          body = raw.match(/^(?:[ \t]*\n)*/)?.[0] ?? '';
          for (const item of token.items ?? []) {
            const blocks: MarkdownToken[] = item.nestedTokens ?? [];
            // The task tokenizer ran before later reference definitions were known.
            const text = item.text ?? '';
            children.push({ type: 'paragraph', raw: text, tokens: lexer.inlineTokens(text) }, ...blocks);
            body += text + '\n';
            if (blocks.length) body += blocks.map(t => t.raw).join('') + '\n';
          }
        }
        const lines = body.split('\n'), originalLines = raw.split('\n');
        let line = 0, next = 0, shift = pos;
        scan(children, 0, body.length, body, i => {
          while (next <= i) {
            const part = lines[line], full = originalLines[line++];
            if (part === undefined || !full?.endsWith(part.trimStart())) {
              uncertain();
              return -1;
            }
            shift += full.length - part.length;
            next += part.length + 1;
          }
          return project(i + shift);
        });
      } else {
        const children = token.type === 'table'
          ? [token.header, ...token.rows].flatMap(row => row.flatMap((cell: MarkdownToken) => cell.tokens ?? []))
          : token.items ?? token.tokens;
        if (children?.length) cursor = scan(children, pos, end, input, project);
        if (token.nestedTokens?.length) scan(token.nestedTokens, cursor, end, input, project);
      }
      cursor = end;
    }
    return cursor;
  }
  scan(lexer.lex(source), 0, source.length);
  return definitions.size ? result.filter(ref => !definitions.has(ref) || used.has(definitions.get(ref)!)) : result;
}

export function isWebImage(src: string): boolean {
  return /^(?:https?:|\/\/|blob:|remoteimg:|about:)/i.test(src);
}
