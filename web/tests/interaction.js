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
check($('btn-update-install').textContent === 'Download' && $('update-progress-text').textContent.includes('Keep Both'), 'a language change cannot relabel a manual download as an in-app update');
cmd('syncPreferences', {language:'zh'});
$('btn-update-install').click();
await until(() => $('update-modal-overlay').classList.contains('hidden'), 'manual download leaves no progress dialog');
cmd('checkUpdates');
receive(checksInFlight.at(-1), {...available});
await until(() => !$('update-modal-overlay').classList.contains('hidden'), 'another check after manual download');
$('btn-update-install').click();
receive(download, null, 'test download failed');
await until(() => !$('btn-update-install').disabled && $('update-progress-text').offsetHeight &&
  $('update-progress-text').textContent.includes('test download failed'), 'installer failure is visible and retryable');
$('btn-update-install').click();
receive(download, {ok:true, restarting:true});
await until(() => $('update-modal-overlay').classList.contains('hidden') && cancellations === 1, 'release the modal before the save prompt without cancelling staging');
cmd('updateRestartCancelled');
check($('toast-text').textContent.includes('更新已取消'), 'report cancellation of the staged update');
cmd('checkUpdates');
receive(checksInFlight.at(-1), {...available});
await until(() => !$('update-modal-overlay').classList.contains('hidden') && !$('btn-update-install').disabled, 'cancelled restart can be retried');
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
await open('Focus.md','ABC');
editor.commands.insertContentAt(4,'X');
cmd('toggleFind');
await wait(100);
$('find-input').focus();
$('find-input').value='search';
check(document.activeElement === $('find-input'),'focus is on find input');
cmd('undo');
check(editor.getMarkdown() === 'ABCX','native undo in find leaves the document alone');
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
cmd('toggleMode');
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
return checks + ' updater, editor and export interaction checks passed';
