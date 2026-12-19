import type { MarkdownToken } from '@tiptap/core';
import { extractAbsorbedBlankLines, MarkdownManager } from '@tiptap/markdown';

export const markdown = new MarkdownManager().instance;

// Textareas and the rendered editor both expose LF even for Windows documents.
export function preserveLineEndings(text: string, original: string): string {
  return original.includes('\r\n') && !/(^|[^\r])\n/.test(original) ? text.replace(/\r?\n/g, '\r\n') : text;
}

// Marked absorbs some trailing whitespace into headings and other blocks.
// Use the same token boundaries as Tiptap's Markdown parser.
export function documentTokens(text: string): MarkdownToken[] {
  return extractAbsorbedBlankLines(markdown.lexer(text));
}

export function emptyParagraphs(raw: string, boundary: boolean): number {
  const separators = (raw.match(/\n\n/g) ?? []).length;
  return Math.max(0, separators - (boundary ? 0 : 1));
}

// Older versions emitted a bare entity only AFTER an empty paragraph.
// Restrict migration to that top-level pattern, not inline text, code, HTML,
// escaped literals, or an isolated user-written entity between normal paragraphs.
export function readBlankParagraphs(text: string): string {
  if (!/(?:\r?\n){2}&nbsp;(?=\r?\n|$)/.test(text)) return text;

  let tokens: MarkdownToken[];
  try {
    tokens = documentTokens(text);
  } catch {
    // Leave the source accessible even if the Markdown parser fails.
    return text;
  }
  const lines = text.split('\n');
  let line = 0;
  let inRun = false;
  for (const [index, token] of tokens.entries()) {
    const raw = token.raw ?? '';
    if (token.type === 'space') {
      inRun = inRun || emptyParagraphs(raw, index === 0) > 0;
    } else if (inRun && token.type === 'paragraph' && /^&nbsp;\n?$/.test(raw) && /^&nbsp;\r?$/.test(lines[line])) {
      lines[line] = lines[line].slice('&nbsp;'.length);
    } else {
      inRun = false;
    }
    line += (raw.match(/\n/g) ?? []).length;
  }
  return lines.join('\n');
}
