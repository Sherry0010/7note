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
  for (const [sample, formulas] of [
    ['系数 \\(x\\)2 次', ['x']],
    ['[系数 \\(x\\)2026](doc.md)', ['x']],
    ['| 表达式 |\n| --- |\n| \\(x\\)2 |', ['x']],
    ['\\(a +\nb\\) 与 $x$$y$', ['a +\nb','x','y']],
    ['预算 $20，$x$ 为数量，税前 $1,200.50。$y$', ['x','y']],
    ['预算 $5 and $10，\\$30，$20$ 与 $x,y$，$x$2', ['20','x,y']],
  ]) {
    open('formula-' + checks + '.md', sample + '\n\n尾');
    command('toggleMode');
    const latex = [...editor.view.dom.querySelectorAll('.math-inline')].map(el => el.dataset.latex);
    if (JSON.stringify(latex) !== JSON.stringify(formulas)) throw Error('wrong math in ' + sample);
    append('!');
    const edited = editor.state.doc;
    command('toggleMode');
    open('formula-reopened-' + checks + '.md', source.value);
    command('toggleMode');
    if (!edited.eq(editor.state.doc)) throw Error('formula changed on reopen ' + sample);
    checks++;
    command('toggleMode');
  }
  for (const [sample, marks, inner] of [
    ['文本内容', ['bold','underline']],
    ['甲文本乙', ['bold','textColor','textHighlight']],
    ['甲文本', ['bold','italic','underline','strike','textColor','textHighlight']],
    ['文本，内容', ['bold','underline']],
    ['文本内容', ['bold','underline'], '本'],
    ['甲文本乙', ['bold','textColor'], '文'],
  ]) {
    open('marks-' + checks + '.md', sample);
    command('toggleMode');
    const from = sample.indexOf('文本') + 1;
    editor.commands.setTextSelection({from, to:from+2});
    for (const [i, mark] of marks.entries()) {
      if (inner && i) editor.commands.setTextSelection({from: sample.indexOf(inner)+1, to: sample.indexOf(inner)+2});
      editor.commands.setMark(mark, {color:'#388899'});
    }
    const edited = editor.state.doc;
    command('toggleMode');
    open('marks-reopened-' + checks + '.md', source.value);
    command('toggleMode');
    expect(sample, 'no stray asterisks around formatted Chinese');
    if (!edited.eq(editor.state.doc) || editor.state.doc.nodeAt(sample.indexOf(inner ?? '文本')+1).marks.length !== marks.length) {
      throw Error('lost combined formatting ' + marks);
    }
    command('toggleMode');
  }
  open('science.md', '10<sup>−3</sup> H<sub>2</sub>O **<u>文本</u>**内容 ' +
    '**<span style="color: #ff0000"><mark style="background-color: yellow">彩色</mark></span>**内容 ' +
    '\x60<sup>9</sup>\x60');
  command('toggleMode');
  for (const [selector, value] of [['sup','−3'],['sub','2'],['u strong','文本'],['mark strong','彩色'],['code','<sup>9</sup>']]) {
    if (editor.view.dom.querySelector(selector)?.textContent !== value) throw Error('wrong inline rendering ' + selector);
    checks++;
  }
  for (const text of ['前*<u>文</u>本*乙', '前**文<u>本</u>**乙', '前~~<u>文</u>~~乙']) {
    const raw = text + '\n\n<!-- 文 -->';
    open('legacy-format-' + checks + '.md', raw);
    if (!editor.view.dom.querySelector('u') || !editor.view.dom.querySelector('strong, em, s')) {
      throw Error('missing legacy marks ' + text);
    }
    editor.view.dispatch(editor.state.tr.insertText('字',2,3));
    command('toggleMode');
    expect(raw.replace('文','字'), 'edit legacy formatting without changing the comment');
    command('toggleMode');
  }
  command('toggleMode');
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
  if (!source.classList.contains('hidden')) command('toggleMode');
  for (const text of ['[待办]', '[1] 文中参考\n\n晚些时候 [2]', '[[项目]]', '> [!NOTE]\n> 正文', '普通\r\n\r\n段落\r\n']) {
    open('literal-' + checks + '.md', text);
    const original = editor.state.doc;
    append('!');
    command('undo');
    command('toggleMode');
    expect(text.replaceAll('\r\n', '\n'), 'undo restores literal brackets and line endings');
    open('literal-reopen-' + checks + '.md', source.value);
    command('toggleMode');
    if (!original.eq(editor.state.doc)) throw Error('literal brackets changed to display math');
    checks++;
  }
  open('typed-brackets.md', '');
  editor.commands.insertContent('[0,1]');
  command('toggleMode');
  open('typed-brackets-reopen.md', source.value);
  command('toggleMode');
  expect('[0,1]', 'new literal brackets stay text after reopen');
  for (const sample of ['[待办]', '[[页面]]', '> [!NOTE]\n> 说明']) {
    open('prefix-' + checks + '.md', sample);
    editor.commands.insertContentAt(sample.startsWith('>') ? 2 : 1, '甲');
    command('toggleMode');
    expect(sample.replace('[', '甲['), 'edit before literal bracket without changing its meaning');
    command('toggleMode');
  }
  open('latex-delimiter.md', '\\[x^2 + y^2\\]');
  if (editor.state.doc.firstChild.type.name !== 'blockMath') throw Error('legitimate display math lost');
  checks++;
  // Always parse a fresh file. Comparing two rendered trees alone misses loss
  // on the first load, and a single save misses growing list indentation.
  const ticks = String.fromCharCode(96).repeat(3);
  for (const [prefix, indent, fence] of [
    ['1. ', '   ', ticks], ['10) ', '    ', '~~~'], ['- ', '  ', ticks],
    ['- [x] ', '   ', '~~~'], ['> 1. ', '>    ', ticks],
  ]) {
    const blank = prefix.startsWith('>') ? '>\n' : '\n';
    const code = 'if ok:\n    print(123)';
    let text = prefix + '步骤\n' + blank + indent + '补充说明\n' + blank +
      indent + fence + 'python\n' + indent + code.replace('\n', '\n' + indent) +
      '\n' + indent + fence + '\n\n末段';
    for (let pass = 0; pass < 5; pass++) {
      open('list-code-' + checks + '.md', text);
      const blocks = [];
      editor.state.doc.descendants(node => { if (node.type.name === 'codeBlock') blocks.push(node); });
      if (blocks.length !== 1 || blocks[0].attrs.language !== 'python' || blocks[0].textContent !== code) {
        throw Error('lost code or indentation in ' + text + ' / ' + editor.state.doc);
      }
      append('！');
      command('toggleMode');
      expect(text + '！', 'preserve list source and code on pass ' + pass);
      text = source.value;
      command('toggleMode');
    }
  }
  for (let text of ['1. 首段\n\n   第一行\n\n   第二行\n\n2. 下一项\n\n正文',
    '1. 示例\n\n   ' + ticks + 'text\n   1. 甲\n   2. 乙\n   ' + ticks + '\n\n正文',
    '此处有链接 [](./附录.md#结果 "参考") 和 [ ](<folder/a b.md> "说明")。\n\n末段']) {
    for (let pass = 0; pass < 6; pass++) {
      open('unchanged-' + checks + '.md', text);
      append('！');
      command('toggleMode');
      expect(text + '！', 'editing the last paragraph leaves the preceding Markdown byte-exact');
      text = source.value;
      command('toggleMode');
    }
  }
  for (const text of [
    '1. 步骤\n\n   说明\n\n   ~~~python\n   value = 1\n   ~~~\n\n2. 结束',
    '  ' + ticks + 'python\n  value = 1\n  ' + ticks,
    '甲[](./附录.md#结果 "标题")和[ ](<folder/a b.md>)value = 1',
  ]) {
    open('inside-' + checks + '.md', text);
    let at;
    editor.state.doc.descendants((node,pos) => {
      if (node.text?.includes('value = 1')) at = pos + node.text.indexOf('value = 1') + 'value = '.length;
    });
    if (at === undefined) throw Error('missing editable text in ' + text);
    editor.view.dispatch(editor.state.tr.insertText('2', at, at + 1));
    for (const [action, expected] of [[null, '2'], ['undo', '1'], ['redo', '2']]) {
      if (action) command(action);
      command('toggleMode');
      expect(text.replace('value = 1', 'value = ' + expected), 'edit inside protected Markdown and undo/redo');
      command('toggleMode');
    }
  }
  open('compact.md', '1. 父\n  1. 子\n  2. 子二\n2. 同级\n\n另一个段落\n\n    代码');
  if (editor.state.doc.firstChild.firstChild.lastChild.type.name !== 'orderedList') throw Error('compact nesting lost');
  checks++;
  for (const sample of [
    '正文\n\n<!-- 作者批注 -->\n\n结论',
    '[1] 文中参考\n\n晚些时候 [2]',
    '正文<!-- 行内批注 -->结论',
    '---\ntitle: "示例"\ntags: [example]\n---\n\n结论',
    '甲[^1]\n\n[^1]: 脚注\n\n结论',
    '[图][fig]\n\n[fig]: a.png\n\n[unused]: b.png\n\n结论',
    '<details>\n<summary>说明</summary>\n内容\n</details>\n\n结论',
    'H<sub>2</sub>O 与 m<sup>2</sup>\n\n结论',
    '| 样品 | 电压 |\n|:----|---:|\n| a | 3.3 | 校准编号 Q78 |\n| b | 2.9 | 校准编号 V36 |\n\n结论',
    '表达式 | 含义\n--- | ---\n$P(A|B)$ | 条件概率\n\n结论',
    '> A | B\n> - | -\n> 1 | 2 | 3\n\n结论',
    '- [x] 任务\n\n  | A | B |\n  | - | - |\n  | 1 | 2 | 3 |\n\n结论',
  ]) {
    open('preserve-' + checks + '.md', sample);
    append('。');
    command('toggleMode');
    expect(sample + '。', 'retain raw Markdown outside an edit');
    command('toggleMode');
    command('undo');
    command('toggleMode');
    expect(sample, 'restore original source on undo');
    command('toggleMode');
    command('redo');
    command('toggleMode');
    expect(sample + '。', 'restore original source on redo');
    command('toggleMode');
  }
  open('hidden-comment.md', '甲<!-- 不能删除 -->乙');
  editor.commands.insertContentAt({ from: 1, to: 3 }, '丙');
  command('toggleMode');
  expect('甲<!-- 不能删除 -->乙', 'unsafe edit across a hidden comment is blocked');
  const indent = shiftKey => source.dispatchEvent(new KeyboardEvent('keydown',
    {key:'Tab', shiftKey, bubbles:true, cancelable:true}));
  open('indent.md', '一\n二\n三');
  source.setSelectionRange(0, 4);
  indent(false);
  expect('  一\n  二\n三', 'indent selection ending at next line start');
  indent(true);
  expect('一\n二\n三', 'unindent the same selected lines');
  command('undo');
  expect('  一\n  二\n三', 'undo multiline unindent in one step');
  command('redo');
  expect('一\n二\n三', 'redo unindent');
  open('mixed-indent.md', '\n\t二\n 三');
  source.setSelectionRange(0, source.value.length);
  indent(true);
  expect('\n二\n三', 'unindent tabs and single spaces without losing a blank first line');
  source.setSelectionRange(2, 2);
  indent(false);
  expect('\n二  \n三', 'insert at caret');
  command('toggleMode');
  const annotated = '第一段\r\n\r\n<!-- 保留 -->\r\n\r\n结论';
  open('enter.md', annotated);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  editor.commands.splitBlock();
  append('新段');
  command('toggleMode');
  expect(annotated.replaceAll('\r\n', '\n') + '\n\n新段', 'type after Enter with a hidden comment');
  command('toggleMode');
  command('undo');
  if (editor.state.doc.lastChild.textContent === '') command('undo');
  command('toggleMode');
  expect(annotated.replaceAll('\r\n', '\n'), 'undo Enter with CRLF and a hidden comment');
  const same = Array(5).fill('甲<!-- 注 -->乙');
  command('toggleMode');
  open('same.md', same.join('\n\n'));
  editor.commands.insertContentAt(editor.state.doc.firstChild.nodeSize * 2 + 2, '中');
  command('toggleMode');
  same[2] = '甲中<!-- 注 -->乙';
  expect(same.join('\n\n'), 'edit the middle occurrence without changing any hidden comments');
  for (const newline of ['\n', '\r\n']) {
    const outline = ['# 一', '', '~~~sh', '# 注释', '~~~', '', '##### 五', '',
      '````', '```', '## 仍在代码中', '````', '', '###### 六', '', '## 末尾'];
    open('outline-' + checks + '.md', outline.join(newline));
    const headings = [...document.querySelectorAll('#outline-list .nav-item')];
    if (headings.map(el => el.title).join() !== '一,五,六,末尾') throw Error('incorrect source headings');
    headings.at(-1).click();
    if (source.selectionStart !== source.value.indexOf('## 末尾')) throw Error('wrong source heading offset');
    checks += 2;
  }
  {
    if (source.classList.contains('hidden')) command('toggleMode');
    const shortcut = (target, code) => target.dispatchEvent(new KeyboardEvent('keydown', {
      key:code.at(-1), code, metaKey:true, shiftKey:code==='KeyL', altKey:code==='KeyT', bubbles:true, cancelable:true,
    }));
    const paragraphs = '第一段\n\n第二段\n\n第三段';
    open('source-menu.md', paragraphs);
    source.focus();
    source.setSelectionRange(5, 8);
    command('toggleTaskList');
    expect('第一段\n\n- [ ] 第二段\n\n第三段', 'source task stays on the selected paragraph');
    shortcut(source,'KeyL');
    expect(paragraphs, 'shortcut removes the selected task');
    command('undo');
    expect('第一段\n\n- [ ] 第二段\n\n第三段', 'undo one task command');
    command('undo');
    expect(paragraphs, 'undo adding the task');
    if (source.selectionStart !== 5 || source.selectionEnd !== 8) throw Error('lost source selection');
    source.setSelectionRange(5,5);
    shortcut(source,'KeyT');
    const table = '第一段\n\n|   |   |   |\n| --- | --- | --- |\n|   |   |   |\n|   |   |   |\n\n第二段\n\n第三段';
    expect(table, 'source table at the caret');
    command('undo');
    expect(paragraphs, 'undo table without switching mode');
    command('insertTable');
    expect(table, 'menu and shortcut insert the same table');
    command('undo');
    source.setSelectionRange(0, 10);
    command('toggleTaskList');
    expect('- [ ] 第一段\n\n- [ ] 第二段\n\n第三段', 'task skips blank lines and a selection ending at the next line');

    const find = document.getElementById('find-input');
    const query = value => {
      find.value = value;
      find.dispatchEvent(new InputEvent('input',{bubbles:true}));
    };
    const result = (count, hit) => {
      const total = document.getElementById('find-count').textContent;
      const active = [...document.querySelectorAll('.ProseMirror .search-match-active')].map(el=>el.textContent).join('');
      if (total !== count || (hit !== undefined && hit !== active)) throw Error('find mismatch: '+total+' '+active);
      checks++;
    };
    open('source-search.md', 'İABCD\n\nAB');
    command('toggleFind');
    query('ab');
    result('1 / 2');
    if (source.selectionStart !== 1 || source.selectionEnd !== 3) throw Error('wrong Unicode source offset');
    source.focus();
    type(' AB');
    result('1 / 3');
    if (source.selectionStart !== source.value.length) throw Error('source search moved caret during typing');
    document.getElementById('find-close').click();
    command('toggleMode');
    open('render-search.md','连接**测试**完成 İABCD [.*]');
    command('toggleFind');
    query('连接测试');
    result('1 / 1','连接测试');
    query('ab');
    result('1 / 1','AB');
    query('[.*]');
    result('1 / 1','[.*]');
    query('完成');
    append('完成');
    result('1 / 2','完成');
    document.getElementById('find-prev').click();
    result('2 / 2','完成');
    find.focus();
    const intact = editor.state.doc;
    for (const code of ['KeyT','KeyL']) shortcut(find, code);
    command('toggleTaskList');
    command('insertTable');
    if (editor.state.doc !== intact) throw Error('auxiliary input changed the document');
    document.getElementById('find-close').click();
    open('math-commands.md','前 $x$ 后');
    document.querySelector('.math-inline').click();
    const input = document.querySelector('.math-popover-input');
    input.value = 'y';
    command('toggleTaskList');
    command('insertTable');
    document.querySelector('.math-popover-btn.primary').click();
    command('toggleMode');
    expect('前 $y$ 后', 'auxiliary commands leave an open formula attached');
  }
  {
    if (!source.classList.contains('hidden')) command('toggleMode');
    const fold = (all = false) => document.querySelector('.heading-fold-btn')
      .dispatchEvent(new MouseEvent('click', {bubbles:true, altKey:all}));
    for (const [from,to,all] of [[12,12,true],[12,12,false],[2,12,false],[12,2,false],[2,18,true],[18,2,false]]) {
      open('fold-'+checks+'.md','ab\n\n# H\n\n## N\n\nbody\n\n# Z\n\nend');
      editor.commands.setTextSelection({from,to});
      fold(all);
      const selection = editor.state.selection;
      if (!selection.empty || selection.from !== 6 || !document.querySelector('.is-folded-hidden')) {
        throw Error('unsafe fold '+[from,to,all,selection.from,selection.to]);
      }
      editor.commands.insertContent('!');
      expect('abH!NbodyZend', 'typing after folding only edits the visible parent');
      command('undo');
      expect('abHNbodyZend','one undo after folding');
    }
    open('fold-outside.md','ab\n\n# H\n\nbody\n\n# Z\n\nend');
    editor.commands.setTextSelection({from:1,to:3});
    fold();
    if (editor.state.selection.from!==1 || editor.state.selection.to!==3) throw Error('unrelated selection moved');
    editor.commands.selectAll();
    if (document.querySelector('.is-folded-hidden')) throw Error('select all includes hidden text');
    checks+=2;
  }
  return checks + ' tab history and Markdown round-trip checks passed';
})()
