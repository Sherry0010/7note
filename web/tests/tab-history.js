// Run inside an isolated WKWebView with the built editor and an empty session.
// Navigation can finish before the editor's module and empty session are ready.
const deadline = Date.now() + 8000;
while (!window.__sevenNoteClose && !window.bootError && Date.now() < deadline) {
  await new Promise(resolve => setTimeout(resolve, 25));
}
if (window.bootError) throw Error('Editor startup: ' + window.bootError);
if (!window.__sevenNoteClose) throw Error('Editor did not finish initialization');
return (() => {
  const command = (type, payload) => window.__sevenNoteCommand({ type, payload });
  const select = index => command('selectTabIndex', index);
  const open = (name, content) => command('openFiles', [{ filePath: '/' + name, title: name, content }]);
  const editor = document.querySelector('.ProseMirror').editor;
  const source = document.querySelector('#source-editor');
  const append = text => editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  let checks = 0;
  function expect(expected, description) {
    const actual = source.classList.contains('hidden') ? editor.state.doc.textContent : source.value;
    if (actual !== expected) throw new Error(description + ': expected ' + expected + ', got ' + actual);
    checks++;
  }
  function type(text) {
    const options = { inputType: 'insertText', data: text, bubbles: true };
    source.dispatchEvent(new InputEvent('beforeinput', options));
    source.setRangeText(text, source.value.length, source.value.length, 'end');
    source.dispatchEvent(new InputEvent('input', options));
  }
  function compose(letters, text) {
    const from = source.value.length;
    source.setSelectionRange(from, from);
    source.dispatchEvent(new CompositionEvent('compositionstart'));
    for (const data of [letters, text]) {
      const options = { inputType: 'insertCompositionText', data, isComposing: true, bubbles: true };
      source.dispatchEvent(new InputEvent('beforeinput', options));
      source.setRangeText(data, from, source.value.length, 'end');
      source.dispatchEvent(new InputEvent('input', options));
    }
    source.dispatchEvent(new CompositionEvent('compositionend', { data: text }));
  }

  // Leave the welcome tab at index zero.
  open('A.md', 'Alpha');
  command('undo');
  expect('Alpha', 'opening A must not create an undo step');
  append('1');
  open('B.md', 'Beta');
  command('undo');
  expect('Beta', 'undo on untouched B');
  append('2');
  select(1);
  command('undo');
  expect('Alpha', 'undo A only');
  select(2);
  expect('Beta2', 'retain B edit');
  command('undo');
  expect('Beta', 'undo B only');
  select(1);
  command('redo');
  expect('Alpha1', 'restore A redo');
  append('3');
  select(2);
  command('redo');
  expect('Beta2', 'editing A must not drop B redo');
  command('newTab');
  command('undo');
  expect('', 'new draft cannot undo into another tab');
  command('closeTab');
  expect('Beta2', 'restore B after closing draft');
  command('undo');
  expect('Beta', 'B history after closing draft');

  command('toggleMode');
  type('4');
  select(1);
  command('undo');
  expect('Alpha13', 'source undo cannot reach B');
  type('5');
  select(2);
  command('undo');
  expect('Beta', 'undo source B');
  select(1);
  source.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));
  expect('Alpha13', 'source keyboard undo A');
  select(2);
  command('redo');
  expect('Beta4', 'source redo B');
  command('toggleMode');
  command('undo');
  expect('Beta4', 'changed source establishes new rendered baseline');
  select(1);
  command('undo');
  expect('Alpha1', 'unchanged source preserves rendered history');

  open('C.md', 'Gamma');
  select(1);
  append('6');
  document.querySelectorAll('.tab-close')[3].click();
  command('undo');
  expect('Alpha1', 'closing a background tab preserves active history');
  command('redo');
  expect('Alpha16', 'redo after closing a background tab');

  open('C.md', 'Gamma');
  append('7');
  command('undo');
  open('C.md', 'updated on disk');
  command('redo');
  expect('updated on disk', 'external replacement clears stale redo');
  command('undo');
  expect('updated on disk', 'external replacement is not an edit');

  command('toggleMode');
  compose('ni', '你');
  compose('hao', '好');
  select(1);
  select(3);
  command('undo');
  expect('updated on disk你', 'undo the last composition only');
  command('undo');
  expect('updated on disk', 'undo the first composition without restoring preedit text');

  // The old paragraph renderer inserted an entity after the first empty block.
  open('legacy.md', '甲\n\n\n\n&nbsp;\n\n&nbsp;\n\n乙');
  expect('甲' + '\n'.repeat(8) + '乙', 'remove only the markers in a run');
  open('leading.md', '\n\n&nbsp;\n\n# 标题\n\n\n\n&nbsp;');
  expect('\n\n\n\n# 标题\n\n\n\n', 'leading and trailing markers');
  open('windows.md', '甲\r\n\r\n\r\n\r\n&nbsp;\r\n\r\n乙');
  expect('甲' + '\n'.repeat(6) + '乙', 'CRLF marker in source textarea');
  const literal = '甲\n\n&nbsp;\n\n正文 &nbsp; 示例\n\n\n\n\\&nbsp;\n\n~~~md\n\n\n\n&nbsp;\n\n~~~';
  open('literal.md', literal);
  expect(literal, 'keep single, inline, escaped and code examples');

  // Split a real paragraph, serialize, and parse in a NEW tab to bypass cached states.
  for (const [before, after, blanks] of [
    ['甲', '乙', 1], ['甲', '乙', 2], ['甲', '乙', 5], ['', '乙', 3], ['甲', '', 3], ['', '', 4],
  ]) {
    open('edit-' + checks + '.md', before + after);
    command('toggleMode');
    editor.commands.setTextSelection(1 + before.length);
    const count = blanks + Number(!!before) + Number(!!after);
    for (let i = 1; i < count; i++) editor.commands.splitBlock();
    command('toggleMode');
    expect(before + '\n\n'.repeat(count - 1) + after, 'plain Markdown for ' + blanks + ' empty paragraphs');
    open('reopen-' + checks + '.md', source.value);
    command('toggleMode');
    const blocks = editor.getJSON().content;
    if (blocks.length !== count || blocks.filter(b => b.type === 'paragraph' && !b.content?.length).length !== blanks) {
      throw new Error('wrong blank count on reopen: ' + JSON.stringify(blocks));
    }
    expect(before + after, 'reopened content');
    command('toggleMode');
  }
  // Edit a different paragraph, then reopen from Markdown without a cached document.
  for (const sample of [
    'a\n\\=', 'a\n\\==', 'a\n\\-', 'a\n\\--',
    '\\# heading', '\\- item', '1\\. item', '\\$x\\$ and $y$ and `$z$`',
    '# 标题 \\$x\\$ 与 $y$ \\#', '### \\###', '## C#',
    '\\$\\$start\\$\\$', '£ \uE000 \\$word\\$ and **\\$strong\\$**',
    '````md\n```\n# text\n$code$\n$$\n```\n````',
    '~~~~~\n````\n~~~~\n~~~~~',
    '![space](<folder/a b.png> "a \\"title\\"")',
    '甲 ![p](a.png) 乙', '> ![p](a.png)', '- ![p](a.png)',
    '![p](a.png)', '![p](a.png)![q](b.png)', '![brackets](<x (y).png>)',
    '甲 <img src="a.png" width="120" /> 乙', '<img src="a.png" width="120" />',
  ]) {
    open('sample-' + checks + '.md', sample + '\n\nTail');
    command('toggleMode');
    editor.state.doc.check();
    const image = document.querySelector('.image-node img');
    if (/!\[|<img /.test(sample) && !image) throw Error('missing image ' + sample);
    if (sample.includes('width="120"') && image.style.width !== '120px') throw Error('lost width');
    if (sample.startsWith('\\') && editor.state.doc.firstChild.type.name !== 'paragraph') throw Error('lost escape');
    if (sample.includes('$y$') && document.querySelectorAll('.ProseMirror .math-inline').length !== 1) throw Error('math altered');
    if (sample === '![p](a.png)') {
      editor.chain().setNodeSelection(1).updateAttributes('image', { width: 180 }).run();
      if (image.style.width !== '180px') throw Error('image resizing failed');
    }
    if (sample.startsWith('甲 ')) editor.commands.insertContentAt(2, '字');
    append('!');
    const edited = editor.state.doc;
    command('toggleMode');
    open('sample-reopened-' + checks + '.md', source.value);
    command('toggleMode');
    editor.state.doc.check();
    if (!edited.eq(editor.state.doc)) throw Error('changed on reopen ' + sample + ' → ' + source.value);
    checks++;
    command('toggleMode');
  }
  // A comparison of two parsed trees alone cannot detect a link lost on the first parse.
  for (const [sample, href, title, alt] of [
    ['[$x$](formula.md)', 'formula.md', null],
    ['[行内 $x$](doc.md "公式")', 'doc.md', '公式'],
    ['[见 $x$ 处](doc.md)', 'doc.md', null],
    ['[![diagram](figure.png) 和 $f(x)$](<a b.pdf> "doc")', 'a b.pdf', 'doc', 'diagram'],
    ['# [$x$ 与 $y$](index.md)', 'index.md', null],
    ['[here](<folder/a b.md>)', 'folder/a b.md', null],
    ['[**here**](<folder/(a b).md> "a \\"title\\"")', 'folder/(a b).md', 'a "title"'],
    ['[![abc](a.png)](b.pdf)', 'b.pdf', null, 'abc'],
    ['[before ![abc](a.png) after](<b c.pdf> "doc")', 'b c.pdf', 'doc'],
    ['[![a](a.png) ![b](b.png)](b.pdf)', 'b.pdf', null, 'a'],
    ['# [![file](<x y.png> "icon")](<a b.pdf> "doc")', 'a b.pdf', 'doc', 'file'],
    ['[<img src="a.png" width="90" alt="pic" />](b.pdf)', 'b.pdf', null, 'pic'],
    ['![C:\\test\\foo](a.png)', null, null, 'C:\\test\\foo'],
    ['![clip\\]board\\[.png](a.png)', null, null, 'clip]board[.png'],
  ]) {
    let text = sample + '\n\nTail', initial;
    for (let pass = 0; pass <= 5; ++pass) {
      open('reparse-' + checks + '-' + pass + '.md', text);
      command('toggleMode');
      editor.state.doc.check();
      const block = editor.state.doc.firstChild, child = block.firstChild;
      const link = child.marks.find(mark => mark.type.name === 'link');
      if (href && (link?.attrs.href !== href || link.attrs.title !== title)) throw Error('lost target or title: ' + text);
      if (alt && (child.type.name !== 'image' || child.attrs.alt !== alt)) throw Error('lost alt: ' + text);
      if (sample.includes('**') && !child.marks.some(mark => mark.type.name === 'bold')) throw Error('lost link formatting');
      if (href && !block.content.content.every(node => node.marks.some(m => m.type.name === 'link' &&
        m.attrs.href === href && m.attrs.title === title))) throw Error('split link around inline content: ' + text);
      if (sample.includes('$') && !block.content.content.some(node => node.type.name === 'inlineMath')) {
        throw Error('linked formula no longer editable: ' + text);
      }
      if (initial && !initial.eq(block)) throw Error('changed after ' + pass + ' edits: ' + text);
      initial = block;
      append('!');
      command('toggleMode');
      text = source.value;
    }
    checks++;
  }
  for (const sample of ['- [见 $x$ 处](doc.md)', '> [见 $x$ 处](doc.md)', '- [x] [见 $x$ 处](doc.md)',
    '| label | link |\n|---|---|\n| text | [$x$](doc.md) |']) {
    let text = sample + '\n\nTail';
    for (let n = 0; n < 3; ++n) {
      open('math-link-' + checks + '-' + n + '.md', text);
      command('toggleMode');
      const math = [];
      editor.state.doc.descendants(node => { if (node.type.name === 'inlineMath') math.push(node); });
      if (math.length !== 1 || !math[0].marks.some(m => m.type.name === 'link' && m.attrs.href === 'doc.md')) {
        throw Error('lost nested formula link: ' + text);
      }
      append('!');
      command('toggleMode');
      text = source.value;
    }
    checks++;
  }
  return checks + ' tab history and Markdown round-trip checks passed';
})()
