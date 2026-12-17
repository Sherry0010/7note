import { imageReferences, portableText } from './imageReferences';

// WebKit's native undo manager belongs to the page, not to the tab displayed
// in the shared textarea. Keep source edits and their selections per document.
interface Snapshot {
  text: string;
  start: number;
  end: number;
}

export class SourceHistory {
  private readonly past: Snapshot[] = [];
  private readonly future: Snapshot[] = [];
  private current: Snapshot;
  private group = '';
  private lastEdit = 0;

  constructor(text: string) {
    this.current = { text, start: 0, end: 0 };
  }

  get text(): string {
    return this.current.text;
  }

  rememberSelection(input: HTMLTextAreaElement, startNewGroup = false): void {
    if (startNewGroup || input.selectionStart !== this.current.start || input.selectionEnd !== this.current.end) {
      this.group = '';
      this.current.start = input.selectionStart;
      this.current.end = input.selectionEnd;
    }
  }

  record(input: HTMLTextAreaElement, inputType: string): void {
    if (input.value === this.current.text) return;
    const now = Date.now();
    const typing = ['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(inputType);
    const composing = inputType === 'insertCompositionText';
    if (inputType !== this.group || (!composing && (!typing || now - this.lastEdit > 500))) {
      this.past.push(this.current);
      // Bound snapshots for long notes and embedded images, keeping at least one undo.
      let size = this.current.text.length;
      for (let i = this.past.length - 2; i >= 0; i--) {
        size += this.past[i].text.length;
        if (size > 4_000_000 || this.past.length - i > 100) {
          this.past.splice(0, i + 1);
          break;
        }
      }
    }
    this.group = inputType;
    this.lastEdit = now;
    this.future.length = 0;
    this.current = { text: input.value, start: input.selectionStart, end: input.selectionEnd };
  }

  replaceImages(urls: Map<string, string | undefined>, imports: string[], submitted: string, written: string): void {
    for (const snapshot of [...this.past, this.current, ...this.future]) {
      const { text, start, end } = snapshot;
      if (!text.includes(';7note=')) continue;
      // Locate references once in the full snapshot, never in a truncated Markdown prefix.
      const pending = new Set<string>();
      const edits = imageReferences(text, imports).flatMap(ref => {
        if (!ref.imported) return [];
        const path = urls.get(ref.imported);
        if (!path) {
          // A real image in an earlier snapshot may now be just a code example.
          const id = ref.imported.match(/;7note=([a-f0-9]+)/i)?.[1];
          if (id && text !== submitted) pending.add(id);
          return [];
        }
        const title = ref.title ? ' "' + ref.title.replace(/["\\]/g, '\\$&') + '"' : '';
        return [{ ...ref, replacement: ref.reference ? '(' + path + title + ')' : path }];
      });
      const remove = pending.size ? imports.filter(id => !pending.has(id)) : imports;
      const prefix = (limit: number) => {
        let output = '', last = 0;
        for (const ref of edits) {
          if (ref.start > limit) break;
          output += text.slice(last, ref.start);
          output += limit >= ref.end ? ref.replacement : ref.replacement.slice(0, limit - ref.start);
          last = ref.end;
        }
        return portableText(output + text.slice(last, limit), remove);
      };
      snapshot.text = text === submitted ? written : prefix(text.length);
      snapshot.start = Math.min(prefix(start).length, snapshot.text.length);
      snapshot.end = end === start ? snapshot.start : Math.min(prefix(end).length, snapshot.text.length);
    }
  }

  move(action: 'undo' | 'redo', input: HTMLTextAreaElement): boolean {
    const next = (action === 'undo' ? this.past : this.future).pop();
    if (!next) return false;
    this.rememberSelection(input);
    (action === 'undo' ? this.future : this.past).push(this.current);
    this.current = next;
    this.restore(input);
    return true;
  }

  restore(input: HTMLTextAreaElement): void {
    this.group = '';
    input.value = this.current.text;
    input.setSelectionRange(this.current.start, this.current.end);
  }
}
