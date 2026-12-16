// Run inside an isolated WKWebView with the built editor and an empty session.
(() => {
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
  return checks + ' tab history and blank paragraph checks passed';
})()
