import { type Command, type Editor, InputRule, Node } from '@tiptap/core';
import katex from 'katex';

export function renderKatexHTML(latex: string, displayMode: boolean): string {
  const trimmed = latex.trim();
  if (!trimmed) {
    return `<span class="math-placeholder">${displayMode ? '点击输入 LaTeX 公式块…' : '公式'}</span>`;
  }
  return katex.renderToString(trimmed, {
    displayMode,
    output: 'html',
    throwOnError: false,
    strict: false,
    trust: false,
  });
}

interface PopoverSession {
  el: HTMLDivElement;
  cleanup: () => void;
}

let activePopover: PopoverSession | null = null;

export function closeMathPopover(): void {
  if (!activePopover) return;
  const session = activePopover;
  activePopover = null;
  session.cleanup();
  session.el.remove();
}

interface OpenMathPopoverOptions {
  anchor: HTMLElement;
  initialLatex: string;
  displayMode: boolean;
  isNewEmpty?: boolean;
  onCommit: (nextLatex: string) => void;
  onDelete: () => void;
  onRefocusEditor: () => void;
}

function openMathPopover(opts: OpenMathPopoverOptions): void {
  closeMathPopover();

  const pop = document.createElement('div');
  pop.className = `math-popover ${opts.displayMode ? 'is-block' : 'is-inline'}`;
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', opts.displayMode ? '编辑 LaTeX 公式块' : '编辑 LaTeX 行内公式');

  const header = document.createElement('div');
  header.className = 'math-popover-header';
  header.innerHTML = `
    <span class="math-popover-title">${opts.displayMode ? 'LaTeX 公式块 ($$)' : 'LaTeX 行内公式 ($)'}</span>
    <span class="math-popover-hint">${opts.displayMode ? '⌘Enter 完成 · Esc 取消' : 'Enter 完成 · Esc 取消'}</span>
  `;

  const textarea = document.createElement('textarea');
  textarea.className = 'math-popover-input';
  textarea.spellcheck = false;
  textarea.rows = opts.displayMode ? 3 : 2;
  textarea.placeholder = opts.displayMode ? '例如：\\sum_{i=1}^{n} x_i = S_n' : '例如：S_1, \\dots, S_n';
  textarea.value = opts.initialLatex;

  const preview = document.createElement('div');
  preview.className = 'math-popover-preview';

  const footer = document.createElement('div');
  footer.className = 'math-popover-footer';

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'math-popover-btn danger';
  deleteBtn.textContent = '删除';

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'math-popover-btn primary';
  doneBtn.textContent = '完成';

  footer.append(deleteBtn, doneBtn);
  pop.append(header, textarea, preview, footer);
  document.body.appendChild(pop);

  const updatePreview = () => {
    const val = textarea.value.trim();
    if (!val) {
      preview.innerHTML = '<span class="math-preview-empty">实时预览</span>';
      return;
    }
    try {
      preview.innerHTML = katex.renderToString(val, {
        displayMode: opts.displayMode,
        output: 'html',
        throwOnError: true,
        strict: false,
        trust: false,
      });
      preview.classList.remove('has-error');
    } catch {
      preview.innerHTML = katex.renderToString(val, {
        displayMode: opts.displayMode,
        output: 'html',
        throwOnError: false,
        strict: false,
        trust: false,
      });
      preview.classList.add('has-error');
    }
  };
  updatePreview();

  const positionPopover = () => {
    const rect = opts.anchor.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const pad = 12;
    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.max(pad, Math.min(window.innerWidth - popRect.width - pad, left));
    let top = rect.bottom + 8;
    if (top + popRect.height > window.innerHeight - pad) {
      top = Math.max(pad, rect.top - popRect.height - 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  };
  positionPopover();

  let closed = false;
  const finishCommit = () => {
    if (closed) return;
    closed = true;
    const val = textarea.value.trim();
    closeMathPopover();
    if (!val) {
      opts.onDelete();
    } else {
      opts.onCommit(val);
    }
    opts.onRefocusEditor();
  };

  const finishCancel = () => {
    if (closed) return;
    closed = true;
    closeMathPopover();
    if (opts.isNewEmpty && !opts.initialLatex.trim()) {
      opts.onDelete();
    }
    opts.onRefocusEditor();
  };

  const finishDelete = () => {
    if (closed) return;
    closed = true;
    closeMathPopover();
    opts.onDelete();
    opts.onRefocusEditor();
  };

  textarea.addEventListener('input', () => {
    updatePreview();
    positionPopover();
  });

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishCancel();
    } else if (e.key === 'Enter') {
      if (!opts.displayMode && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        finishCommit();
      } else if (opts.displayMode && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        finishCommit();
      }
    }
  });

  doneBtn.addEventListener('click', () => finishCommit());
  deleteBtn.addEventListener('click', () => finishDelete());

  const onOutsideMouseDown = (e: MouseEvent) => {
    if (e.target instanceof globalThis.Node && (pop.contains(e.target) || opts.anchor.contains(e.target))) {
      return;
    }
    finishCommit();
  };

  const onResize = () => positionPopover();

  window.setTimeout(() => {
    if (!closed) {
      document.addEventListener('mousedown', onOutsideMouseDown, true);
      window.addEventListener('resize', onResize);
    }
  }, 0);

  activePopover = {
    el: pop,
    cleanup: () => {
      document.removeEventListener('mousedown', onOutsideMouseDown, true);
      window.removeEventListener('resize', onResize);
    },
  };

  textarea.focus();
  textarea.setSelectionRange(0, textarea.value.length);
}

function findInlineMathStart(src: string): number {
  let best = -1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      if (src[i + 1] === '(') {
        best = i;
        break;
      }
      i++;
      continue;
    }
    if (ch === '`') {
      const m = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(src.slice(i));
      if (m) {
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === '$') {
      if (src[i + 1] === '$') {
        i++;
        continue;
      }
      best = i;
      break;
    }
  }
  return best;
}

function normalizeLegacyDoubleEscapedInline(latex: string): string {
  // Repair inline math whose backslashes were double-escaped when saved as plain text prior to v0.6.0
  // (e.g. "$c\\in\\{\\textit{private}\\}$"), without touching matrices/environments or legitimate line breaks.
  if (latex.includes('\\begin{')) return latex;
  const hasDoubleCmd = /\\\\(?:[a-zA-Z]+|[{}])/.test(latex);
  const hasSingleCmd = /(?:^|[^\\])\\(?:[a-zA-Z]+|[{}])/.test(latex);
  if (hasDoubleCmd && !hasSingleCmd) {
    return latex.replace(/\\\\([a-zA-Z]+|[{}])/g, '\\$1');
  }
  return latex;
}

function tokenizeInlineMath(src: string): { type: 'inlineMath'; raw: string; latex: string } | undefined {
  // \( ... \) inline LaTeX syntax
  if (src.startsWith('\\(')) {
    for (let i = 2; i < src.length; i++) {
      if (src[i] === '\n' && src[i + 1] === '\n') return undefined;
      if (src[i] === '\\') {
        if (src[i + 1] === ')') {
          const latex = normalizeLegacyDoubleEscapedInline(src.slice(2, i).trim());
          if (!latex) return undefined;
          return {
            type: 'inlineMath',
            raw: src.slice(0, i + 2),
            latex,
          };
        }
        i++;
      }
    }
    return undefined;
  }

  // $...$ inline LaTeX syntax
  if (src[0] !== '$' || src[1] === '$') return undefined;
  if (!src[1] || /[\s\n]/.test(src[1])) return undefined;

  for (let i = 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') return undefined;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '$') {
      if (i <= 1) return undefined;
      if (/\s/.test(src[i - 1])) return undefined;
      // Avoid misparsing currency like "$5 and $10"
      if (src[i + 1] && /[0-9]/.test(src[i + 1])) return undefined;
      const latex = normalizeLegacyDoubleEscapedInline(src.slice(1, i));
      return {
        type: 'inlineMath',
        raw: src.slice(0, i + 1),
        latex,
      };
    }
  }
  return undefined;
}

function openNodePopover(
  editor: Editor,
  dom: HTMLElement,
  getPos: (() => number | undefined) | boolean,
  nodeTypeName: 'inlineMath' | 'blockMath',
  currentLatex: string,
  displayMode: boolean,
  isNewEmpty = false,
): void {
  openMathPopover({
    anchor: dom,
    initialLatex: currentLatex,
    displayMode,
    isNewEmpty,
    onCommit: (nextLatex) => {
      if (typeof getPos !== 'function') return;
      const pos = getPos();
      if (typeof pos !== 'number') return;
      const curNode = editor.state.doc.nodeAt(pos);
      if (!curNode || curNode.type.name !== nodeTypeName) return;
      editor
        .chain()
        .command(({ tr }) => {
          tr.setNodeMarkup(pos, undefined, { ...curNode.attrs, latex: nextLatex });
          return true;
        })
        .run();
    },
    onDelete: () => {
      if (typeof getPos !== 'function') return;
      const pos = getPos();
      if (typeof pos !== 'number') return;
      const curNode = editor.state.doc.nodeAt(pos);
      if (!curNode || curNode.type.name !== nodeTypeName) return;
      editor
        .chain()
        .command(({ tr }) => {
          tr.delete(pos, pos + curNode.nodeSize);
          return true;
        })
        .run();
    },
    onRefocusEditor: () => {
      editor.commands.focus();
    },
  });
}

/** Inline LaTeX math node ($...$ and \(...\)) with lossless Markdown round-trip and click-to-edit popover */
export const InlineMath = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) =>
          el.getAttribute('data-latex') ||
          el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ||
          el.textContent ||
          '',
        renderHTML: (attrs) => ({ 'data-latex': String(attrs.latex ?? '') }),
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'span[data-type="inline-math"]' },
      {
        tag: 'span.katex',
        priority: 60,
        getAttrs: (el) => {
          const htmlEl = el as HTMLElement;
          if (htmlEl.closest('.katex-display')) return false;
          const tex = htmlEl.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
          return tex ? { latex: tex } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', { ...HTMLAttributes, 'data-type': 'inline-math', class: 'math-inline' }];
  },

  markdownTokenizer: {
    name: 'inlineMath',
    level: 'inline',
    start(src: string) {
      return findInlineMathStart(src);
    },
    tokenize(src: string) {
      return tokenizeInlineMath(src);
    },
  },

  parseMarkdown(token) {
    return {
      type: 'inlineMath',
      attrs: { latex: String((token as { latex?: string }).latex ?? '') },
    };
  },

  renderMarkdown(node) {
    const latex = String(node.attrs?.latex ?? '');
    return `$${latex}$`;
  },

  addInputRules() {
    return [
      new InputRule({
        find: /\$([^\s$](?:[^$\n]|\\.)*?[^\s$\\]|[^\s$\\])\$$/,
        handler: ({ state, range, match, chain }) => {
          if (state.selection.$from.parent.type.name === 'codeBlock') return null;
          if (range.from > 1) {
            const prevChar = state.doc.textBetween(range.from - 1, range.from, '', '');
            if (prevChar === '\\' || prevChar === '$') return null;
          }
          const latex = match[1];
          if (!latex) return null;
          chain()
            .deleteRange(range)
            .insertContent({ type: this.name, attrs: { latex } })
            .run();
        },
      }),
    ];
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('span');
      dom.className = 'math-inline';
      dom.dataset.type = 'inline-math';
      dom.contentEditable = 'false';
      dom.title = '点击编辑公式';

      let currentLatex = String(node.attrs.latex ?? '');
      const render = (latex: string) => {
        currentLatex = latex;
        dom.dataset.latex = latex;
        dom.innerHTML = renderKatexHTML(latex, false);
      };
      render(currentLatex);

      dom.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openNodePopover(editor, dom, getPos, 'inlineMath', currentLatex, false);
      });

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          const nextLatex = String(updatedNode.attrs.latex ?? '');
          if (nextLatex !== currentLatex) {
            render(nextLatex);
          }
          return true;
        },
        selectNode() {
          dom.classList.add('is-selected');
        },
        deselectNode() {
          dom.classList.remove('is-selected');
        },
        stopEvent(event) {
          return event.type === 'click';
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});

function standaloneMathMarker({ $from, empty }: Editor['state']['selection'], marker = '$$'): boolean {
  const paragraph = $from.parent;
  return empty && paragraph.type.name === 'paragraph' && $from.parentOffset === paragraph.content.size &&
    paragraph.content.size === marker.length && paragraph.textContent === marker;
}

const replaceMathMarker: Command = ({ state, tr }) => {
  const type = state.schema.nodes.blockMath;
  if (!type) return false;
  const { $from } = state.selection;
  tr.replaceWith($from.before(), $from.after(), type.create({ latex: '' }));
  return true;
};

/** Display/Block LaTeX math node ($$...$$ and \[...\]) with lossless Markdown round-trip and click-to-edit popover */
export const BlockMath = Node.create({
  name: 'blockMath',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) =>
          el.getAttribute('data-latex') ||
          el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ||
          el.textContent ||
          '',
        renderHTML: (attrs) => ({ 'data-latex': String(attrs.latex ?? '') }),
      },
    };
  },

  parseHTML() {
    return [
      { tag: 'div[data-type="block-math"]' },
      {
        tag: 'span.katex-display',
        priority: 65,
        getAttrs: (el) => {
          const tex = (el as HTMLElement).querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
          return tex ? { latex: tex } : false;
        },
      },
      {
        tag: 'div.katex-display',
        priority: 65,
        getAttrs: (el) => {
          const tex = (el as HTMLElement).querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
          return tex ? { latex: tex } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { ...HTMLAttributes, 'data-type': 'block-math', class: 'math-block' }];
  },

  markdownTokenizer: {
    name: 'blockMath',
    level: 'block',
    start(src: string) {
      const m = /(?:^|\n)[ ]{0,3}(?:\$\$|\\\[)/.exec(src);
      if (!m) return -1;
      return m.index + (m[0].startsWith('\n') ? 1 : 0);
    },
    tokenize(src: string) {
      // Single-line $$...$$
      const single = /^[ ]{0,3}\$\$[ \t]*([^\n]+?)[ \t]*\$\$[ \t]*(?:\n+|$)/.exec(src);
      if (single) {
        return {
          type: 'blockMath',
          raw: single[0],
          latex: single[1].trim(),
        };
      }
      // Multi-line $$\n...\n$$
      const multi = /^[ ]{0,3}\$\$[ \t]*\n([\s\S]*?)\n[ ]{0,3}\$\$[ \t]*(?:\n+|$)/.exec(src);
      if (multi) {
        return {
          type: 'blockMath',
          raw: multi[0],
          latex: multi[1].trim(),
        };
      }
      // \[ ... \]
      const bracket = /^[ ]{0,3}\\\[\s*([\s\S]*?)\s*\\\][ \t]*(?:\n+|$)/.exec(src);
      if (bracket) {
        return {
          type: 'blockMath',
          raw: bracket[0],
          latex: bracket[1].trim(),
        };
      }
      return undefined;
    },
  },

  parseMarkdown(token) {
    return {
      type: 'blockMath',
      attrs: { latex: String((token as { latex?: string }).latex ?? '') },
    };
  },

  renderMarkdown(node) {
    const latex = String(node.attrs?.latex ?? '').trim();
    return `$$\n${latex}\n$$`;
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^\$\$\s$/,
        handler: ({ state, commands, match }) => {
          // Tiptap passes a draft state that already includes the typed space.
          if (!this.editor.state.selection.empty || !standaloneMathMarker(state.selection, match[0])) return null;
          if (!commands.command(replaceMathMarker)) return null;
        },
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => standaloneMathMarker(editor.state.selection) && editor.commands.command(replaceMathMarker),
    };
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('div');
      dom.className = 'math-block';
      dom.dataset.type = 'block-math';
      dom.contentEditable = 'false';
      dom.title = '点击编辑公式块';

      let currentLatex = String(node.attrs.latex ?? '');
      const render = (latex: string) => {
        currentLatex = latex;
        dom.dataset.latex = latex;
        dom.innerHTML = renderKatexHTML(latex, true);
      };
      render(currentLatex);

      dom.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openNodePopover(editor, dom, getPos, 'blockMath', currentLatex, true);
      });

      // If newly created empty block via $$ + Enter/Space, auto-open editor popover
      if (!currentLatex) {
        window.setTimeout(() => {
          if (dom.isConnected && !currentLatex) {
            openNodePopover(editor, dom, getPos, 'blockMath', '', true, true);
          }
        }, 20);
      }

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false;
          const nextLatex = String(updatedNode.attrs.latex ?? '');
          if (nextLatex !== currentLatex) {
            render(nextLatex);
          }
          return true;
        },
        selectNode() {
          dom.classList.add('is-selected');
        },
        deselectNode() {
          dom.classList.remove('is-selected');
        },
        stopEvent(event) {
          return event.type === 'click';
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});
