// A pending local image copied into SSH stays embedded without the editor-only ID.
cmd('toggleMode');
await until(() => source.value === 'remote0', 'verified SSH tab for clipboard transfer');
const embedded = '![photo](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)';
edit(embedded.replace(';base64', ';7note=' + 'f'.repeat(32) + ';base64'));
cmd('save');
await until(async () => (await fixture()).remote === embedded && source.value === embedded && !dirty(), 'SSH write strips the local import ID');
cmd('undo');
check(source.value === 'remote0', 'undo after SSH image transfer');
cmd('redo');
check(source.value === embedded, 'redo uses the portable SSH URI');
cmd('undo');
cmd('save');
await until(async () => (await fixture()).remote === 'remote0' && !dirty(), 'restore SSH test baseline');
cmd('toggleMode');

// Simulate out-of-order check results without invoking the real updater.
const handler = window.webkit.messageHandlers.sevenNote;
const forward = handler.postMessage.bind(handler);
const checksInFlight = [];
let download, cancellations = 0;
handler.postMessage = message => {
  const {id,action} = message;
  if (action === 'checkUpdates') checksInFlight.push(id);
  else if (action === 'installUpdate') {
    if (message.payload.downloadUrl === 'manual') {
      check(!message.payload.sha256, 'a manual download never requests automatic installation');
      receive(id, {ok:true, openedBrowser:true});
      return;
    }
    check(message.payload.version === '9.0.0' && message.payload.sha256 === 'f'.repeat(64), 'pass expected release and digest to the installer');
    download = id;
  }
  else if (action === 'cancelUpdate') {
    cancellations++;
    receive(id, {ok:true});
    receive(download, {ok:false,cancelled:true});
  } else forward(message);
};
cmd('checkUpdates');
cmd('checkUpdates');
check(checksInFlight.length === 2,'two outstanding checks');
check($('toast-text').textContent.includes('正在检查'), 'checking from the app menu gives immediate feedback');
const available = {ok:true,hasUpdate:true,latestVersion:'9.0.0',canAutoInstall:true,downloadUrl:'offline',sha256:'f'.repeat(64)};
receive(checksInFlight[1],available);
await wait(60);
const tabCount = () => document.querySelectorAll('.tab-item').length;
const initialTabs = tabCount();
cmd('newTab');
check(tabCount()===initialTabs && $('update-modal-overlay').contains(document.activeElement), 'update dialog blocks document commands');
$('btn-update-install').click();
check(download && $('btn-update-install').disabled, 'download started');
cmd('updateProgress', 0.999);
check($('update-progress-text').textContent.includes('99%') && $('btn-update-later').textContent === '取消更新', 'allow cancellation until download completes');
cmd('updateProgress', 1);
check($('update-progress-text').textContent.includes('校验') && !$('update-progress-text').textContent.includes('重启'), 'checking the package does not imply an imminent restart');
receive(checksInFlight[0],{...available,latestVersion:'8.0.0'});
await wait(80);
check($('btn-update-install').disabled && $('update-new-ver').textContent === 'v9.0.0', 'ignore late update while downloading');
cmd('checkUpdates');
check(checksInFlight.length === 2, 'no checks during download');
$('btn-update-later').click();
await wait(60);
check(cancellations === 1,'cancel still reaches owner after a late check');
cmd('checkUpdates');
receive(checksInFlight.at(-1),{...available,canAutoInstall:false,sha256:''});
await wait(60);
cmd('updateProgress',1);
check($('btn-update-install').textContent === '前往下载' && $('update-progress-text').textContent.includes('无法验证'), 'late progress cannot obscure a missing checksum');
$('btn-update-close').click();
cmd('openSettings');
sel('[data-settings-tab="about"]').click();
$('btn-check-updates').click();
receive(checksInFlight.at(-1), null, 'offline');
await until(() => !$('btn-check-updates').disabled && $('update-check-status').offsetHeight &&
  $('update-check-status').textContent.includes('offline'), 'failed check is visible inside About and permits retry');
$('btn-check-updates').click();
receive(checksInFlight.at(-1), {ok:true, hasUpdate:false});
await until(() => $('update-check-status').textContent.includes('最新版本'), 'check result stays visible above the settings overlay');
$('btn-check-updates').click();
receive(checksInFlight.at(-1), {...available, canAutoInstall:false, manualReason:'location', downloadUrl:'manual'});
await until(() => $('update-progress-text').textContent.includes('替换') && $('update-progress-text').textContent.includes('保留两者'), 'explain how to replace a copy that cannot be updated in place');
cmd('syncPreferences', {language:'en'});
check(sel('.theme-card-name').textContent === 'Paper Plum' && $('btn-focus-mode').title.startsWith('Focus Mode'),
  'theme and focus labels follow English');
check($('btn-update-install').textContent === 'Download' && $('update-progress-text').textContent.includes('Keep Both'), 'a language change cannot relabel a manual download as an in-app update');
cmd('syncPreferences', {language:'zh'});
$('btn-update-install').click();
await until(() => !$('update-modal-overlay').open, 'manual download leaves no progress dialog');
cmd('checkUpdates');
receive(checksInFlight.at(-1), {...available});
await until(() => $('update-modal-overlay').open, 'another check after manual download');
$('btn-update-install').click();
receive(download, null, 'test download failed');
await until(() => !$('btn-update-install').disabled && $('update-progress-text').offsetHeight &&
  $('update-progress-text').textContent.includes('test download failed'), 'installer failure is visible and retryable');
$('btn-update-install').click();
receive(download, {ok:true, restarting:true});
await until(() => !$('update-modal-overlay').open && cancellations === 1, 'release the modal before the save prompt without cancelling staging');
cmd('updateRestartCancelled');
check($('toast-text').textContent.includes('更新已取消'), 'report cancellation of the staged update');
cmd('checkUpdates');
receive(checksInFlight.at(-1), {...available});
await until(() => $('update-modal-overlay').open && !$('btn-update-install').disabled, 'cancelled restart can be retried');
$('btn-update-close').click();
handler.postMessage = forward;

const editor = sel('.ProseMirror').editor;
const open = async (file,text) => cmd('openFiles', [(await fixture({file,text})).file]);
const pdfMessages = [];
handler.postMessage = msg => {
  if (msg.action !== 'exportPdf') return forward(msg);
  pdfMessages.push(msg.payload);
  receive(msg.id, {exported:false});
};
await until(() => editor.getMarkdown() === 'remote0','SSH file is loaded');
editor.commands.setContent('![bad](localimg://file?path=/private/example.png) ![wrong](remoteimg://file?host=other&path=/p.png) ![good](./p.png)', {contentType:'markdown'});
cmd('exportPdf');
await until(() => pdfMessages.length === 1, 'received remote PDF payload');
check(pdfMessages[0].remoteHostId === 'first' && !pdfMessages[0].html.includes('localimg:') &&
  !pdfMessages[0].html.includes('host=other') && pdfMessages[0].html.includes('host=first'), 'remote PDF bound to its own channel');
await open('Images.md','![file](file:///tmp/some%20file.png) ![bad](remoteimg://file?host=first&path=/x.png)');
cmd('exportPdf');
await until(() => pdfMessages.length === 2,'received local PDF payload');
check(!pdfMessages[1].remoteHostId && !pdfMessages[1].html.includes('remoteimg:') &&
  decodeURIComponent(pdfMessages[1].html).includes('localimg://file?path=/tmp/some file.png'), 'file URL resolves only for local PDF');
handler.postMessage = forward;
const image = new File(['data'], 'example.png', {type:'image/png'});
editor.commands.setNodeSelection(1);
const rich = editor.view.serializeForClipboard(editor.state.selection.content());
check(!rich.text && rich.dom.querySelector('img'), 'copy a real inline image without a file');
const richTransfer = {items:[],files:[],getData: type => type === 'text/html' ? rich.dom.innerHTML : ''};
function transferEvent(type, data) {
  const event = new Event(type, {bubbles:true, cancelable:true});
  Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', {value:data});
  editor.view.dom.dispatchEvent(event);
}
await open('Code.md','~~~js\nconst a=1;\nconst b=2;\n~~~');
const before = editor.getMarkdown();
for (const at of [1,11,22]) {
  editor.commands.setTextSelection(at);
  editor.view.props.handlePaste(editor.view,{clipboardData:{items:[{type:image.type,getAsFile:()=>image}]},preventDefault(){}});
  await wait(80);
  check(editor.getMarkdown() === before && $('toast-text').textContent.includes('代码块'), 'paste does not split fenced code at ' + at);
}
editor.commands.setTextSelection(11);
transferEvent('paste',richTransfer);
check(editor.getMarkdown() === before && !sel('.ProseMirror .image-node'), 'rich image paste leaves the entire code fence intact');
const hit = editor.view.posAtCoords;
try {
  editor.view.posAtCoords = () => ({pos:11,inside:0});
  editor.view.props.handleDrop(editor.view,{dataTransfer:{files:[image]},preventDefault(){}});
  await wait(80);
  check(editor.getMarkdown() === before, 'drop does not split fenced code');
  transferEvent('drop', richTransfer);
  check(editor.getMarkdown() === before, 'rich image drop leaves the fence intact');
} finally { editor.view.posAtCoords = hit; }

transferEvent('paste',{items:[],getData:type => type === 'text/plain' ? 'sample' : ''});
check(editor.state.doc.firstChild.type.name === 'codeBlock' && editor.state.doc.firstChild.textContent === 'const a=1;sample\nconst b=2;', 'ordinary code paste still works');
cmd('save');
await until(async () => (await fixture({file:'Code.md'})).file.content === before.replace('1;', '1;sample'), 'saved code stays inside one fence');
{
  const paste = text => transferEvent('paste',{items:[],getData: type => type === 'text/plain' ? text : ''});
  for (const [i, text] of ['**加粗**','行内 $x$ 公式','[链接](paper.md)','[](paper.md#1 "备用")','[ ](paper.md)'].entries()) {
    await open('Inline'+i+'.md','甲乙');
    editor.commands.setTextSelection(2);
    paste(text);
    check(editor.state.doc.childCount === 1 && editor.getMarkdown() === '甲'+text+'乙', 'paste inline Markdown '+i);
    cmd('undo');
    check(editor.getMarkdown() === '甲乙', 'undo inline paste '+i);
  }
  const list = '1. 步骤\n\n   说明\n\n   ~~~python\n   print(123)\n   ~~~\n\n2. 结束\n\n末段';
  await open('PastedList.md','');
  paste(list);
  cmd('save');
  await until(async () => (await fixture({file:'PastedList.md'})).file.content === list, 'paste and save the complete list');
  if (!source.classList.contains('hidden')) cmd('toggleMode');
  check(editor.state.doc.textContent.includes('print(123)'), 'code remains visible after list paste');
  const body = list.replace('末段', '链接 [](./附录.md#结果 "参考")。\n\n末段').replaceAll('\n', '\r\n');
  await open('NestedCode.md',body);
  editor.commands.insertContentAt(editor.state.doc.content.size - 1,'!');
  cmd('save');
  await until(async () => !dirty() && (await fixture({file:'NestedCode.md'})).file.content === body+'!',
    'disk preserves CRLF, nested code and empty-label links outside an edit');
  await open('Tilde.md','');
  paste('~~~js\nconst x = 1\n~~~');
  const button = sel('.code-copy-btn');
  check(button && editor.state.doc.firstChild.attrs.language === 'js', 'tilde fence pastes as code');
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  try {
    Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:async()=>{throw Error('denied')}}});
    button.click();
    await until(() => button.textContent.includes('手动复制'), 'never report a rejected clipboard write as copied');
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else delete navigator.clipboard;
  }
}
await open('Rich.md','abc');
editor.commands.setTextSelection(2);
transferEvent('paste',richTransfer);
check(!!sel('.ProseMirror .image-node'), 'rich images still paste outside code');
const linkedMath = '[$x$](formula.md) 与 [见 $y$ 处](<doc 1.md> "说明")\n\nTail';
await open('Formula.md',linkedMath);
editor.commands.insertContentAt(editor.state.doc.content.size-1,'!');
cmd('save');
await until(async () => !dirty() && (await fixture({file:'Formula.md'})).file.content === linkedMath+'!',
  'editing another paragraph saves formula links including URL and title');
{
  await open('MathOutline.md', '# $E=mc^2$\n\n## 求解 $a$\n\n甲\n\n## 求解 $b$\n\n乙');
  const headings = () => [...document.querySelectorAll('#outline-list .nav-item')];
  await until(() => headings().map(h=>h.title).join('|') === '$E=mc^2$|求解 $a$|求解 $b$', 'math stays identifiable in headings');
  headings()[2].click();
  check(editor.state.selection.$from.parent.lastChild.attrs.latex === 'b', 'click the correct formula heading');
  await open('Nested.md', '- [x] 父任务\n  - [ ] 待查\n  - [x] 完成\n- [ ] 计划\n  1. 一\n     - 子项\n  2. 二');
  const tasks = [...document.querySelectorAll('.tiptap li[data-checked] > div > p')];
  const crossed = p => getComputedStyle(p).textDecorationLine === 'line-through';
  check(tasks.map(crossed).join() === 'true,false,true,false' &&
    getComputedStyle(tasks[1]).color === getComputedStyle(tasks[3]).color &&
    getComputedStyle(tasks[0].parentElement).textDecorationLine === 'none', 'each task has its own completed style');
  const list = [...document.querySelectorAll('.tiptap ol li')];
  check(list.length === 3 && list.every(li=>getComputedStyle(li).display === 'list-item' && getComputedStyle(li).listStyleType !== 'none') &&
    list[1].getBoundingClientRect().top >= list[0].querySelector('p').getBoundingClientRect().bottom, 'numbered and bulleted lists keep their own lines');
}
{
  const text = '# 标题\n\n开头选择中文 English 结束\n\n第二段继续选择文本';
  await open('MouseSelection.md', text);
  const view = editor.view, doc = editor.state.doc;
  const position = (s) => {
    let found;
    doc.descendants((node, pos) => {
      if (node.isText && node.text.includes(s)) found = pos + node.text.indexOf(s);
    });
    return found;
  };
  const point = pos => {
    const r = view.coordsAtPos(pos);
    return [Math.round(r.left), Math.round((r.top + r.bottom) / 2)];
  };
  const drag = async (from, to) => {
    // The bridge acknowledges event delivery before WebKit processes mouseup.
    let released = false;
    document.addEventListener('mouseup', () => { released = true; }, {once:true});
    await fixture({points:[point(from), point(to)]}, 'dragText');
    await until(() => released && editor.state.selection.anchor === from && editor.state.selection.head === to,
      'WebKit drag keeps direction and endpoint ' + from + ' to ' + to);
  };
  view.focus();
  const [left, top] = point(1);
  const firstGlyph = document.elementFromPoint(left + 1, top);
  check(firstGlyph?.closest('h1') && !firstGlyph.closest('button'), 'heading disclosure leaves the first glyph selectable');
  const start = position('选择中文'), end = position(' English');
  const hit = view.posAtCoords;
  let hits = 0;
  let tracking = false;
  document.addEventListener('mousedown', () => {
    tracking = view.dom.classList.contains('is-selecting-text');
  }, {once:true});
  try {
    view.posAtCoords = function(coords) { hits++; return hit.call(this, coords); };
    await drag(start, end);
    check(window.getSelection().toString() === '选择中文' && !hits, 'native drag avoids duplicate pointer hit tests');
    check(tracking && view.dom.isContentEditable && !view.dom.classList.contains('is-selecting-text'),
      'a native drag returns to editing on mouseup');
    await drag(position('继续'), position('结束'));
    check(!dirty() && editor.state.doc === doc, 'reverse cross-paragraph drag leaves content unchanged');
  } finally { view.posAtCoords = hit; }

  cmd('toggleFind');
  $('find-input').value = '选择';
  $('find-input').dispatchEvent(new InputEvent('input', {bubbles:true}));
  const decorations = name => editor.state.plugins.find(p=>p.key.startsWith(name)).props.decorations(editor.state);
  const folds = decorations('sevenNoteHeadingFold'), marks = decorations('sevenNoteSearch');
  editor.commands.setTextSelection({from:start, to:end});
  check(marks.find().length === 2 && marks === decorations('sevenNoteSearch') &&
    folds === decorations('sevenNoteHeadingFold'), 'selection reuses search and heading decorations');
  $('find-next').click();
  check(marks !== decorations('sevenNoteSearch'), 'changing the active match refreshes the highlights');
  $('find-input').value = '';
  $('find-close').click();
  view.focus();
  await drag(start, end);
  check(view.dom.isContentEditable && view.hasFocus() && document.execCommand('insertText', false, '替换'),
    'the editor accepts input immediately after a drag');
  await until(() => editor.getMarkdown() === text.replace('选择中文','替换'), 'typing replaces only the dragged text');
  cmd('undo');
  check(editor.state.doc.eq(doc), 'undo restores the dragged text in one step');
}
for (const [index, viaTab] of [[0,false],[1,false],[2,true]]) {
  await open('Columns'+index+'.md','| L | C | R |\n| :--- | :---: | ---: |\n| A | B | C |\n| D | E | F |');
  let cursor;
  editor.state.doc.descendants((n,p)=>{ if (n.text === ['L','A','F'][index]) cursor = p + 1; });
  editor.commands.setTextSelection(cursor);
  const before = editor.state.doc;
  if (viaTab) editor.view.someProp('handleKeyDown', f=>f(editor.view,new KeyboardEvent('keydown',{key:'Tab',code:'Tab',keyCode:9})));
  else sel('[data-table-cmd=addRowAfter]').click();
  const rows = () => editor.state.doc.firstChild;
  const aligned = () => rows().childCount === 4 && rows().child(index+1).textContent === '' &&
    rows().child(index+1).content.content.map(cell=>cell.attrs.align).join() === 'left,center,right';
  check(aligned(), 'inherit column alignment after row '+index);
  cmd('undo');
  check(before.eq(editor.state.doc), 'undo row in one step');
  cmd('redo');
  check(aligned(), 'redo keeps column alignment');
  if (!index) {
    cmd('toggleFind');
    check($('find-bar').getBoundingClientRect().bottom <= $('table-bar').getBoundingClientRect().top,
      'table commands remain visible under Find');
    const bar = $('table-bar').getBoundingClientRect();
    check(bar.height > 0 && bar.bottom <= $('editor-scroll').getBoundingClientRect().top &&
      bar.bottom <= sel('.tiptap th').getBoundingClientRect().top, 'table commands leave the header visible');
    const format = $('format-bar').getBoundingClientRect();
    check(!format.height || (format.top >= bar.bottom && format.bottom <= sel('.statusbar').getBoundingClientRect().top),
      'table commands and status do not cover the format panel');
    $('find-close').click();
    check(document.activeElement !== $('find-input'), 'closing Find immediately releases undo focus');
  }
}
{
  const block = '# 第一个\n\n显示\n\n# 第二个\n\n折叠';
  await open('Fold.md',block);
  document.querySelectorAll('.heading-fold-btn')[1].click();
  cmd('toggleMode');
  edit('# 新增\n\n引言\n\n'+block);
  cmd('toggleMode');
  check(sel('.is-folded-hidden')?.textContent === '折叠', 'fold remains on the same heading after source insertion');
  await open('Outline.md','[ref]: a.md\n\n[ref]: b.md\n\n'+'行\n\n'.repeat(100)+'# 最后一章');
  cmd('toggleMode');
  $('editor-scroll').scrollTop = 0;
  sel('#outline-list .nav-item').click();
  check(source.selectionStart === source.value.indexOf('# 最后一章') && $('editor-scroll').scrollTop > 0,
    'outline locates the actual line after repeated definitions and scrolls the containing view');
  const page = $('editor-scroll');
  page.scrollTop = 0;
  cmd('toggleFind');
  $('find-input').value = '最后一章';
  $('find-input').dispatchEvent(new InputEvent('input',{bubbles:true}));
  await wait(320);
  check(source.selectionStart === source.value.indexOf('最后一章') && page.scrollTop + page.clientHeight > page.scrollHeight - 130,
    'source search still shows the last line after the Find bar resizes the page');
  $('find-input').value = '';
  $('find-close').click();
  cmd('toggleMode');
  const active = sel('.tab-item.active').getBoundingClientRect();
  check(active.right <= $('tabs-strip').getBoundingClientRect().right + 1, 'keep newly opened tab in view');
  await open('Count.md', '一 < 二 之间 > 三 <!-- 不计入 --> $x$');
  const count = $('status-words').textContent;
  cmd('toggleMode');
  check(count === '5 字' && $('status-words').textContent === count,'count visible text consistently across modes');
  cmd('toggleMode');
}
await open('Focus.md','ABC');
editor.commands.insertContentAt(4,'X');
cmd('toggleFind');
await wait(100);
$('find-input').focus();
check(document.activeElement === $('find-input'),'focus is on find input');
cmd('undo');
check(editor.getMarkdown() === 'ABCX','native undo in find leaves the document alone');
document.execCommand('insertText', false, 'ABC');
check($('find-count').textContent === '1 / 1', 'Find matches typed text after editing another document');
cmd('undo');
check(!$('find-input').value && $('find-count').textContent === '0 / 0' && editor.getMarkdown() === 'ABCX',
  'undo after replacing selected text stays in Find and refreshes match count');
$('find-input').dispatchEvent(new KeyboardEvent('keydown',{key:'z',metaKey:true,shiftKey:true,bubbles:true,cancelable:true}));
check($('find-input').value === 'ABC' && $('find-count').textContent === '1 / 1' &&
  sel('.ProseMirror .search-match-active')?.textContent === 'ABC', 'keyboard redo in Find restores only the search');
$('find-close').click();
editor.view.focus();
await wait(70);
check(document.activeElement === editor.view.dom,'focus returned to the editor');
cmd('undo');
check(editor.getMarkdown() === 'ABC','normal native undo still works');
cmd('toggleFind');
await wait(100);
cmd('redo');
check(editor.getMarkdown() === 'ABC','redo stays out of the document too');
$('find-close').click();

cmd('toggleMode');
await open('source-focus.md','ABC');
edit('ABCX');
cmd('toggleFind');
await wait(90);
cmd('undo');
check(source.value === 'ABCX', 'native undo in find leaves source unchanged');
$('find-close').click();
source.focus();
cmd('undo');
check(source.value === 'ABC', 'source retains its own undo');
source.setSelectionRange(1,2);
cmd('openSettings');
source.focus();
document.execCommand('insertText',false,'Q');
cmd('redo');
check(source.value==='ABC' && $('settings-overlay').contains(document.activeElement), 'settings isolate source text and redo');
$('btn-settings-close').click();
check(source.selectionStart===1 && source.selectionEnd===2, 'settings restore source selection');
cmd('toggleMode');
{
  await open('Settings.md','abc');
  editor.commands.insertContentAt(4,'X');
  editor.commands.setTextSelection({from:2,to:3});
  editor.view.focus();
  const count = tabCount();
  const shortcut = (key) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
    {key,metaKey:key!=='Escape',bubbles:true,cancelable:true}));
  cmd('openSettings');
  editor.view.focus();
  document.execCommand('insertText',false,'Q');
  cmd('undo');
  cmd('toggleFind');
  cmd('newTab');
  shortcut('t');
  shortcut('f');
  await wait(70);
  check(editor.getMarkdown()==='abcX' && $('settings-overlay').contains(document.activeElement), 'settings isolate rendered typing and undo');
  check(tabCount()===count && !$('find-input').offsetWidth, 'settings block native and keyboard commands');
  shortcut('Escape');
  await until(() => document.activeElement===editor.view.dom, 'escape restores editor focus');
  check(editor.state.selection.from===2 && editor.state.selection.to===3,'settings restore rendered selection');
  cmd('undo');
  check(editor.getMarkdown()==='abc','settings leave document undo intact');
  editor.commands.setTextSelection(4);
  document.execCommand('insertText',false,'!');
  await until(() => editor.getMarkdown()==='abc!', 'type through native WebKit before opening a form');
  $('btn-ssh-add').click();
  const alias = $('ssh-in-alias');
  alias.focus();
  cmd('undo');
  await wait(60);
  check(editor.getMarkdown()==='abc!', 'empty form undo cannot reach the previous native typing group');
  document.execCommand('insertText',false,'demo');
  cmd('undo');
  shortcut('z');
  check(!alias.value && editor.getMarkdown()==='abc!', 'native and keyboard undo stop at the start of the field');
  cmd('redo');
  const host = $('ssh-in-host');
  host.focus();
  document.execCommand('insertText',false,'test.invalid');
  shortcut('z');
  check(!host.value && alias.value==='demo', 'undo stays in the current field');
  alias.focus();
  cmd('toggleFind');
  shortcut('t');
  check(alias.value==='demo' && document.activeElement===alias && tabCount()===count, 'SSH form keeps editing focus and redo');
  cmd('undo');
  $('btn-ssh-add-cancel').click();
  $('btn-ssh-add').click();
  cmd('redo');
  check(!alias.value, 'reopening the form clears prior field history immediately');
  await wait(90);
  document.execCommand('insertText',false,'new');
  cmd('undo');
  check(!alias.value, 'a delayed close event cannot erase new field history');
  cmd('redo');
  await open('AfterDialog.md','opened after dialog');
  check(tabCount()===count && alias.value==='new', 'defer external open without dismissing the form');
  $('btn-ssh-add-cancel').click();
  await until(() => editor.getMarkdown()==='opened after dialog' && tabCount()===count+1, 'replay file request after closing dialog');
}
const space = () => editor.view.someProp('handleTextInput', f => f(editor.view,3,3,' ',()=>editor.state.tr.insertText(' ')));
const enter = () => editor.view.someProp('handleKeyDown', f => f(editor.view,
  new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true})));
await open('Suffix.md','suffix');
editor.commands.insertContentAt(1,'$$');
editor.commands.setTextSelection(3);
check(!space() && editor.state.doc.textContent === '$$suffix','math shortcut preserves suffix');
editor.commands.setTextSelection({from:3,to:6});
check(!space() && editor.state.doc.textContent === '$$suffix','math shortcut respects a selection');
editor.commands.setTextSelection(3);
enter();
check(editor.state.doc.textContent === '$$suffix' && !sel('.ProseMirror .math-block'), 'Enter keeps the suffix outside a formula');
await open('ImageSuffix.md','![pic](x.png)');
editor.commands.insertContentAt(1,'$$');
editor.commands.setTextSelection(3);
check(!space() && !!sel('.ProseMirror .image-node'), 'Space keeps the image after the marker');
enter();
check(!!sel('.ProseMirror .image-node') && !sel('.ProseMirror .math-block'), 'Enter keeps the image after the marker');
cmd('newTab');
editor.commands.insertContentAt(1,'$$');
editor.commands.setTextSelection(3);
check(enter() && editor.state.doc.firstChild.type.name === 'blockMath','Enter converts a standalone marker');
cmd('newTab');
editor.commands.insertContentAt(1,'$$');
editor.commands.setTextSelection(3);
check(space() && editor.state.doc.firstChild.type.name === 'blockMath','math shortcut still works on a standalone marker');
const mathInput = () => sel('.math-popover-input');
const cancelMath = () => mathInput().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
const changeFormula = (latex, type = 'inline') => {
  sel('.ProseMirror .math-' + type).click();
  const input = mathInput();
  input.value = latex;
  input.dispatchEvent(new InputEvent('input', {bubbles:true}));
};
await until(mathInput, 'new math block opens its input');
cancelMath();
check(!mathInput() && !sel('.ProseMirror .math-block'), 'Escape removes only the new empty block');
await open('EmptyFormula.md','$$\n\n$$\n\nTail');
await wait(40);
check(!mathInput() && sel('.ProseMirror .math-block'), 'an existing empty formula stays in the file');
changeFormula('unused','block');
cancelMath();
check(sel('.ProseMirror .math-block') && !dirty(), 'Escape preserves an existing empty block');
{
  const long = 'x_i + '.repeat(40) + 'y \\tag{4-8}';
  const short = 'E = mc^2 \\tag{4-9}';
  const original = '$$\n' + long + '\n$$\n\n$$\n' + short + '\n$$\n\n尾';
  await open('NumberedMath.md', original);
  const [wide, narrow] = document.querySelectorAll('.ProseMirror .math-block');
  wide.click();
  await document.fonts.ready;
  for (const [box, label] of [[wide, 'editor'], [sel('.math-popover-preview'), 'live preview']]) {
    const tag = box.querySelector('.katex-tag');
    const last = [...box.querySelectorAll('.katex-base')].at(-1);
    check(box.scrollWidth > box.clientWidth && tag?.textContent === '(4-8)' &&
      tag.getBoundingClientRect().left > last.getBoundingClientRect().right + 4,
      label + ' places the number beyond the entire long formula');
    box.scrollLeft = box.scrollWidth;
    const end = tag.getBoundingClientRect(), bounds = box.getBoundingClientRect();
    check(end.left > last.getBoundingClientRect().right + 4 && end.left >= bounds.left && end.right <= bounds.right + 1,
      label + ' scrolls to the complete number without overlap');
  }
  cancelMath();
  const parts = narrow.querySelectorAll('.katex-base');
  const bounds = narrow.getBoundingClientRect();
  const center = (parts[0].getBoundingClientRect().left + parts[parts.length - 1].getBoundingClientRect().right) / 2;
  check(Math.abs(center - (bounds.left + bounds.right) / 2) < 1 &&
    narrow.querySelector('.katex-tag').getBoundingClientRect().right > bounds.right - 24,
    'a short formula remains centered with its number on the right');
  cmd('toggleMode');
  check(!dirty() && source.value === original, 'inspecting numbered formulas preserves the original Markdown');
  cmd('toggleMode');
  const aligned = '\\begin{align}\na &= ' + long + ' \\\\\nb &= c \\tag{4-9}\n\\end{align}';
  changeFormula(aligned, 'block');
  const preview = sel('.math-popover-preview');
  const numbers = preview.querySelector('.katex-tag');
  check(numbers?.textContent.includes('(4-8)(4-9)') &&
    numbers.getBoundingClientRect().left > preview.querySelector('.katex-base').getBoundingClientRect().right,
    'live edits keep both align numbers clear of the widest row');
  cmd('save');
  await until(async () => !dirty() && (await fixture({file:'NumberedMath.md'})).file.content === original.replace(long, aligned),
    'saving a numbered multiline equation changes only its LaTeX');
}
{
  const file = 'InlineBreaks.md', original = '$x$\n\n' + '段落\n\n'.repeat(60) + '尾';
  await open(file, original);
  changeFormula('x +\ny');
  sel('.math-popover-btn.primary').click();
  cmd('save');
  cmd('toggleMode');
  check(mathInput()?.value === 'x +\ny' && mathInput().getAttribute('aria-invalid') === 'true' &&
    sel('.math-popover-preview').textContent.includes('公式块') && source.classList.contains('hidden') &&
    !dirty() && (await fixture({file})).file.content === original, 'invalid multiline inline math stays editable without saving or navigating');
  const scroll = $('editor-scroll');
  const top = () => sel('.math-popover').getBoundingClientRect().top;
  scroll.scrollTop = 920;
  await until(() => scroll.scrollTop > 800 && top() === 12, 'follow the scrolled formula to the top boundary');
  changeFormula('x+y');
  check(top() >= 0 && sel('.math-popover-btn.primary').getBoundingClientRect().bottom < innerHeight, 'completion button stays visible');
  scroll.scrollTop = 0;
  await until(() => top() > 12 && mathInput().value === 'x+y', 'popover returns with the edited formula');
  sel('.math-popover-btn.primary').click();
  check(!mathInput() && editor.getMarkdown().startsWith('$x+y$'), 'corrected formula commits');
  changeFormula('a\nb');
  cancelMath();
  check(!mathInput() && editor.getMarkdown().startsWith('$x+y$'), 'Escape still cancels a multiline edit');
}
const formulaFile = 'FormulaInput.md';
const formulaDisk = async () => (await fixture({file:formulaFile})).file.content;
await open(formulaFile, '前 $x$ 后\n\n$$\nb\n$$\n\n尾');
changeFormula('x^{10}+1');
cmd('flushSession');
await wait(100);
check(mathInput()?.value === 'x^{10}+1', 'a session snapshot leaves pending formula input alone');
mathInput().dispatchEvent(new KeyboardEvent('keydown',{key:'s',metaKey:true,bubbles:true,cancelable:true}));
await until(async () => !mathInput() && !dirty() && (await formulaDisk()).includes('$x^{10}+1$'), 'save commits pending inline formula');
changeFormula('cancelled');
cancelMath();
check(!mathInput() && !dirty() && editor.getMarkdown().includes('$x^{10}+1$'), 'Escape cancels an existing formula edit');
changeFormula('c','block');
const inspection = await window.__sevenNoteClose('inspect','formula','cancel');
check(inspection.ok && inspection.dirty.some(t=>t.title===formulaFile), 'quit includes unconfirmed block formula');
await window.__sevenNoteClose('cancel','formula','cancel');
check(editor.getMarkdown().includes('$$\nc\n$$') && (await formulaDisk()).includes('$$\nb\n$$'), 'cancel quit keeps the edited block in memory');
changeFormula('y');
cmd('toggleMode');
check(source.value.includes('$y$') && !mathInput(), 'source mode receives the inline change');
cmd('toggleMode');
changeFormula('z');
const tabIndex = document.querySelectorAll('.tab-item').length - 1;
cmd('newTab');
check(!mathInput() && editor.getMarkdown()==='', 'new tab does not inherit a pending formula');
select(tabIndex);
check(editor.getMarkdown().includes('$z$'), 'tab switch preserves the edited formula');
cmd('save');
await until(async () => !dirty() && (await formulaDisk()).includes('$z$'), 'saved switched formula');
changeFormula('w');
let closeNames;
handler.postMessage = msg => {
  if (msg.action !== 'confirmCloseUnsaved') return forward(msg);
  closeNames = msg.payload.dirty.map(t=>t.title);
  receive(msg.id,'save');
};
cmd('closeTab');
await until(async () => closeNames?.includes(formulaFile) && !sel('.tab-item.active').title.includes(formulaFile) &&
  (await formulaDisk()).includes('$w$'), 'close tab asks before saving the edited formula');
handler.postMessage = forward;
$('toggle-auto-reload').click();
await open('LateReloadFormula.md','A $x$');
await wait(150);
await fixture({hold:'readFile',file:'LateReloadFormula.md',text:'B $x$'});
await until(async ()=>(await fixture()).held, 'start automatic reload before opening formula');
changeFormula('late');
sel('.math-popover-btn.primary').click();
await fixture({release:true});
await until(()=>prompt() && conflict() && editor.getMarkdown()==='A $late$', 'a late automatic reload preserves the formula and prompts');
await closeDialog('ssh-change-keep');
await open('ReloadFormula.md','A $x$');
await wait(150);
changeFormula('y');
await fixture({file:'ReloadFormula.md',text:'B $x$'});
await until(()=>sel('.active .tab-change'), 'record an external change during formula input');
check(!prompt() && mathInput()?.value==='y', 'automatic reload waits for the pending formula');
sel('.math-popover-btn.primary').click();
await until(()=>prompt() && conflict() && editor.getMarkdown()==='A $y$', 'committed formula turns the external edit into a conflict');
await closeDialog('ssh-change-keep');
$('toggle-auto-reload').click();
changeFormula('held');
const dispatchMath = editor.view.dispatch;
try {
  editor.view.dispatch = () => {};
  cmd('save');
  cmd('newTab');
  check(mathInput()?.value==='held' && editor.getMarkdown()==='A $y$', 'blocked formula commit preserves the input and blocks navigation');
} finally { editor.view.dispatch = dispatchMath; }
cancelMath();
for (const action of ['exportDocx', 'exportPdf']) {
  const details = 'missing-01.png\n<lost>.tiff';
  handler.postMessage = msg => {
    if (msg.action === action) receive(msg.id, {exported:false, error:details});
    else forward(msg);
  };
  cmd(action);
  await until(() => $('export-error')?.open, action + ' shows persistent error');
  check($('export-error').textContent.includes(details) && !$('export-error').querySelector('lost'), 'plain text missing image list');
  sel('#export-error button').click();
  await until(() => !$('export-error'), 'dismiss export error');
  handler.postMessage = forward;
}
cmd('flushSession');
const restored = await fixture({},'loadSession');
check(restored.tabs?.length && !('windowId' in restored) && !('windowCount' in restored),
  'load session keeps documents without native window bookkeeping');

const sessions = [];
let setDefault = true;
const mockSession = message => {
  const {id, action} = message;
  if (action === 'saveSession') sessions.push(message);
  else if (action === 'confirmCloseUnsaved') receive(id, 'discard');
  else if (action === 'chooseNotesDir') receive(id, {path:'/fixture'});
  else if (action === 'setDefaultMarkdownApp') {
    receive(id, {ok:setDefault, error:setDefault ? undefined : 'fixture error', isDefaultMarkdownApp:setDefault,
      notesDir:'', pdfDir:'', docxDir:'', defaultAppName:'fixture', appVersion:'1.1.5'});
  } else forward(message);
};
handler.postMessage = mockSession;
check(window.webkit.messageHandlers.sevenNote.postMessage === mockSession, 'mock native settings before testing feedback');
cmd('syncPreferences',{language:'en',backup:{auto:false}});
$('btn-set-default-app').click();
await until(() => $('toast-text').textContent.includes('default Markdown editor'), 'localized default editor success');
setDefault = false;
$('btn-set-default-app').click();
await until(() => $('toast-text').textContent === 'Failed: fixture error', 'localized default editor failure');
$('btn-change-notes-dir').click();
await until(() => $('toast-text').textContent === 'Updated default notes folder', 'localized notes folder feedback');

cmd('newTab');
check(sel('.tab-item.active .tab-title').textContent === 'Untitled Draft' &&
  sel('.nav-item.active .draft-badge').textContent === 'Draft', 'new draft uses the selected language');
cmd('syncPreferences',{language:'zh'});
cmd('toggleMode');
const status = () => $('status-path').textContent;
edit('first recovery');
cmd('flushSession');
check(sessions.length === 1 && status().includes('尚未暂存'), 'no success before recovery commit');
edit('newer edit');
receive(sessions[0].id, true);
await wait(60);
check(status().includes('尚未暂存'), 'late acknowledgement cannot cover more recent edits');
cmd('flushSession');
edit('latest recovery');
cmd('flushSession');
receive(sessions[2].id, false);
receive(sessions[1].id, true);
await until(() => status().includes('暂存失败') && $('toast-text').textContent.includes('暂存失败'),
  'failed session remains visible after stale success');
cmd('syncPreferences',{language:'en'});
check(status().includes('failed'), 'draft warning follows language changes');
cmd('syncPreferences',{language:'zh'});
await wait(3500);
await until(() => sessions.length === 4 && sessions[3].payload.tabs.at(-1).content === 'latest recovery',
  'automatic retry without further edits');
edit('focus loss');
cmd('flushSession');
check(sessions.length === 5 && sessions[4].payload.tabs.at(-1).content === 'focus loss', 'loss of focus immediately submits latest text');
receive(sessions[4].id, true);
receive(sessions[3].id, null, 'late failure');
await until(() => status().includes('已自动暂存') && dirty(), 'stale failure does not undo recovery or clear unsaved work');
for (let i=0; i<10 && sessions.length===5; ++i) {
  edit('continuous typing ' + i);
  await wait(110);
}
check(sessions.length === 6 && sessions[5].payload.tabs.at(-1).content === source.value, 'continuous edits cannot starve recovery saves');
receive(sessions[5].id, true);
await until(() => status().includes('已自动暂存'), 'periodic commit acknowledged');
const lastDraft = source.value;
cmd('closeTab');
await until(() => document.body.inert && sessions.length === 7, 'await explicit close commit');
receive(sessions[6].id, false);
await until(() => !document.body.inert && source.value === lastDraft && dirty() && status().includes('暂存失败'),
  'failed closing session keeps the draft');
cmd('flushSession');
receive(sessions[7].id, true);
await until(() => status().includes('已自动暂存') && dirty(), 'retry after aborted close keeps draft dirty');
handler.postMessage = forward;
return checks + ' updater, editor, session and export interaction checks passed';
