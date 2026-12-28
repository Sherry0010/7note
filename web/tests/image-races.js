const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const editor = sel('.ProseMirror').editor;
const open = async (file,text='abc') => {
  cmd('openFiles',[(await fixture({file,text})).file]);
  editor.commands.setTextSelection(4);
};
function delayed(name) {
  const read = FileReader.prototype.readAsDataURL;
  let finish;
  FileReader.prototype.readAsDataURL = function(file) {
    finish = success => success ? read.call(this,file) : this.onerror(new Event('error'));
  };
  const file = new File([Uint8Array.from(atob(png), c=>c.charCodeAt(0))],name+'.png',{type:'image/png'});
  const clipboardData = {items:[{type:file.type,getAsFile:()=>file}]};
  try { editor.view.props.handlePaste(editor.view,{clipboardData,preventDefault(){}}); }
  finally { FileReader.prototype.readAsDataURL = read; }
  return finish;
}
const last = () => select(document.querySelectorAll('.tab-item').length - 1);
const md = () => editor.getMarkdown();
const disk = async file => (await fixture({file})).file.content;
{
  const file = 'backed-before-save.md', key = 'local:' + root + '/' + file;
  const versions = async () => (await fixture({op:'list',key},'versions')).versions;
  const read = async id => (await fixture({op:'read',key,id},'versions')).content;
  await open(file);
  delayed('snapshot')(true);
  await until(() => md().includes(';7note='), 'pasted image awaiting extraction');
  cmd('quickBackup');
  await until(async () => (await versions())[0]?.kind === 'manual', 'manual snapshot before extracting images');
  const original = (await versions())[0].id;
  check((await read(original)).includes('about:blank#image-not-backed-up'), 'manual version excludes image bytes');
  cmd('save');
  await until(async () => (await disk(file)).includes('.assets/') && !dirty(), 'saved Markdown links to extracted image');
  cmd('closeTab');
  await until(() => !sel('.tab-item.active')?.title.includes(file), 'close without further edits');
  const latest = (await versions())[0];
  check(latest.kind === 'auto' && await read(latest.id) === await disk(file), 'close preserves the actual saved image path');
  check((await read(original)).includes('about:blank#image-not-backed-up'), 'original manual version is immutable');
}
{
  const file = 'timed-image.md', key = 'local:' + root + '/' + file;
  const schedule = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
  let fire;
  window.setTimeout = (fn,ms,...args) => {
    if (!(ms >= 299000 && ms <= 300000)) return schedule(fn,ms,...args);
    fire = () => { fire = undefined; fn(...args); };
    return -1;
  };
  window.clearTimeout = id => { if (id === -1) fire = undefined; else clear(id); };
  const latest = async () => {
    const [v] = (await fixture({op:'list',key},'versions')).versions;
    return v?.kind === 'auto' ? (await fixture({op:'read',key,id:v.id},'versions')).content : '';
  };
  try {
    await open(file);
    delayed('timed')(true);
    await until(() => md().includes(';7note=') && fire, 'pasted image schedules timed backup');
    fire();
    await until(async () => (await latest()).includes('image-not-backed-up'), 'timed snapshot contains only a placeholder');
    cmd('save');
    await until(async () => !dirty() && (await disk(file)).includes('.assets/') && fire, 'final image path restarts backup timer');
    fire();
    await until(async () => await latest() === await disk(file), 'next timed snapshot matches final Markdown without another edit');
  } finally {
    window.setTimeout = schedule;
    window.clearTimeout = clear;
  }
}
const ordered = text => text.includes('![A.png]') && text.indexOf('![A.png]') < text.indexOf('![B.png]');
for (const background of [false,true]) {
  const file = 'queue'+background+'.md';
  await open(file);
  const a = delayed('A'), b = delayed('B');
  if (background) select(0);
  b(true);
  await wait(80);
  if (!background) check(!md().includes('![B.png]'), 'B waits for A');
  a(true);
  await wait(140);
  if (background) last();
  await until(() => ordered(md()), 'two pastes preserve order and original tab '+background);
  cmd('save');
  await until(async () => ordered(await disk(file)) && !(await disk(file)).includes(';7note='), 'both images saved '+background);
}
await open('joined.md');
const a = delayed('A');
cmd('save');
const b = delayed('B');
a(true);
await wait(150);
check(await disk('joined.md') === 'abc','save waits for a newly queued import');
b(true);
await until(async () => ordered(await disk('joined.md')) && !dirty(),'one save includes both images');
for (const resave of [false, true]) {
  const file = 'saveDuringRead' + resave + '.md';
  await open(file);
  const finish = delayed('A');
  cmd('save');
  editor.commands.insertContentAt(1, 'updated-');
  if (resave) cmd('save');
  finish(true);
  if (resave) {
    await until(async () => {
      const saved = await disk(file);
      return !dirty() && saved.includes('updated-abc') && saved.includes('![A.png]') && !saved.includes(';7note=');
    }, 'repeat save while importing persists requested text with image');
  } else {
    await until(() => md().includes('![A.png]') && $('toast-text').textContent.includes('重新保存'), 'edit during import asks for explicit retry');
    check(await disk(file) === 'abc', 'no implicit save of later typing during import');
  }
}
await open('retry.md');
const c = delayed('A');
cmd('save');
const d = delayed('B');
cmd('save');
c(true);
await wait(100);
d(false);
await wait(110);
check(await disk('retry.md') === 'abc' && md().includes('![A.png]') && dirty(), 'later failure stops pending write');
await open('patch.md');
delayed('A')(true);
await until(()=>md().includes(';7note='),'first file in editor');
await fixture({hold:'saveFile'});
cmd('save');
await until(async ()=>(await fixture()).held, 'save has reached native bridge');
const later = delayed('B');
await fixture({release:true});
await until(()=>md().includes('patch.assets/'), 'A URL replaced');
later(true);
await until(()=>ordered(md()) && dirty(),'pending bookmark survives saved URL update');
cmd('save');
await until(async()=>ordered(await disk('patch.md')) && !dirty(),'both images persist across saves');
$('toggle-auto-reload').click();
for (const success of [false,true]) {
  const file='External'+success+'.md';
  await open(file);
  await wait(160);
  const finish = delayed('A');
  await fixture({file,text:'disk update'});
  await until(()=>sel('.active .tab-change'),'record external update during paste');
  check(!prompt() && md()==='abc','no early prompt or reload');
  finish(success);
  if (success) {
    await until(()=>prompt() && conflict() && md().includes('![A.png]'),'offer conflict choices after paste');
    await closeDialog('ssh-change-keep');
  } else {
    await until(()=>md()==='disk update' && !dirty(),'resume clean auto-reload after failed paste');
  }
}
$('toggle-auto-reload').click();
cmd('toggleMode');
$('toggle-autosave').click();
const before = document.querySelectorAll('.tab-item').length;
cmd('openFiles',[(await fixture({file:'Move.md',text:'original'})).file]);
await fixture({hold:'saveFile'});
edit('unsaved text');
await until(async ()=>(await fixture()).held,'automatic write paused at old path');
await fixture({file:'Move.md',rename:'Moved.md'});
const moved=(await fixture({file:'Moved.md'})).file;
cmd('openFiles',[moved]);
await wait(80);
check(document.querySelectorAll('.tab-item').length === before+1 && source.value === 'unsaved text','no duplicate while saving');
await fixture({release:true});
await until(async () => (await disk('Moved.md')) === 'unsaved text' && !dirty(), 'pending move rebinds and reschedules save');
check(!(await fixture()).paths.includes('Move.md') && document.querySelectorAll('.tab-item').length === before+1,'old file not recreated');
$('toggle-autosave').click();
$('toggle-auto-reload').click();
cmd('openFiles',[(await fixture({file:'Read.md',text:'first'})).file]);
await wait(150);
await fixture({hold:'readFile'});
await fixture({file:'Read.md',text:'next'});
await until(async ()=>(await fixture()).held,'reload paused');
await fixture({file:'Read.md',rename:'ReadMoved.md'});
cmd('openFiles',[(await fixture({file:'ReadMoved.md'})).file]);
await fixture({release:true});
await until(()=>source.value==='next' && sel('.active.tab-item').title.includes('ReadMoved.md'), 'move during reload');
check(document.querySelectorAll('.tab-item').length === before+2,'one tab after reload');

$('toggle-auto-reload').click();
const file = 'Queued.md';
cmd('openFiles',[(await fixture({file,text:'original'})).file]);
await fixture({hold:'saveFile'});
edit('first');
cmd('save');
await until(async ()=>(await fixture()).held, 'hold local write');
edit('second');
cmd('save');
edit('third, unsaved');
select(0);
await fixture({release:true});
await until(async () => await disk(file) === 'second', 'queued local save writes submitted bytes to the original tab');
last();
check(dirty() && source.value === 'third, unsaved', 'later local edits survive and stay dirty');
await fixture({hold:'saveFile'});
cmd('save');
await until(async ()=>(await fixture()).held, 'hold local write before external change');
edit('queued before external change');
cmd('save');
await fixture({file,text:'external',release:true});
await until(prompt, 'conflict on first write blocks the pending save');
await closeDialog('ssh-change-keep');
check(await disk(file) === 'external' && source.value === 'queued before external change' && dirty(), 'no overwrite after failure');

// Changing the destination needs a new choice, not a replay to a different path.
const handler = window.webkit.messageHandlers.sevenNote;
const send = handler.postMessage.bind(handler);
let choose;
handler.postMessage = msg => {
  if (msg.action === 'saveFile' && msg.payload.forceSaveAs) choose = () => send(msg);
  else send(msg);
};
await fixture({panel:'Copy/Queued.md'});
cmd('saveAs');
await until(() => choose, 'hold destination selection');
edit('after save as');
cmd('save');
choose();
await until(async () => await disk('Copy/Queued.md') === 'queued before external change', 'save as writes first submitted text');
await wait(150);
check(await disk(file) === 'external' && await disk('Copy/Queued.md') === 'queued before external change' &&
  source.value === 'after save as' && dirty(), 'ordinary save cannot follow a pending destination change');
handler.postMessage = send;
cmd('syncPreferences',{watchLocalFiles:false});
const legacy = (await fixture({file:'Legacy.md',text:'original'})).file;
delete legacy.revision;
cmd('openFiles',[legacy]);
await fixture({hold:'readFile'});
edit('first legacy');
cmd('save');
await until(async ()=>(await fixture()).held, 'hold local baseline check');
edit('second legacy');
cmd('save');
edit('unrequested legacy');
await fixture({release:true});
await until(async () => await disk('Legacy.md') === 'second legacy' && dirty() &&
  source.value === 'unrequested legacy', 'baseline check retains queued save without including later edits');

const imageName = 'cloud?#.png';
const encoded = encodeURIComponent(imageName);
await fixture({file:imageName, image:png});
const links = '![query](' + encoded + '?v=2)\n\n![fragment](' + root + '/' + encoded + '#icon)';
cmd('openFiles',[(await fixture({file:'Links.md',text:links})).file]);
cmd('toggleMode');
const displayed = () => [...document.querySelectorAll('.ProseMirror .image-node img')];
await until(() => displayed().length === 2 && displayed().every(img => img.naturalWidth === 1),
  'relative and absolute image paths ignore query and fragment while decoding the filename');
cmd('toggleMode');
edit(links + '\n\n<img src="' + encoded + '?a=1&amp;b=2#icon">');
cmd('organizeImages');
await until(() => $('images-apply') && !$('images-apply').disabled, 'preview images with URL parameters');
check($('images-count').textContent.includes('本地 3'), 'all three references resolve to the same source');
sel('#image-organizer [value=move]').click();
sel('#images-risk input').click();
$('images-apply').click();
await until(async () => !(await fixture()).paths.includes(imageName) && !document.body.inert, 'verify parsed URLs before moving');
const asset = './Links.assets/' + encoded;
check(await disk('Links.md') === '![query](' + asset + '?v=2)\n\n![fragment](' + asset + '#icon)\n\n<img src="' +
  asset + '?a=1&amp;b=2#icon">', 'move preserves URL parameters and raw HTML entities');
select(0);
await until(() => source.value === 'remote0', 'open the simulated SSH document');
edit('![relative](' + encoded + '?v=3)\n\n![absolute](/dir/' + encoded + '#icon)');
cmd('toggleMode');
const remoteURLs = displayed().map(img => new URL(img.src));
check(remoteURLs.length === 2 && remoteURLs.every(url => url.protocol === 'remoteimg:' && url.searchParams.get('host') === 'first') &&
  remoteURLs[0].searchParams.get('path') === '/' + imageName && remoteURLs[1].searchParams.get('path') === '/dir/' + imageName,
  'SSH image requests use only the decoded path and the active connection');
{
  const paste = (html, names, plain='') => {
    const files = names.map(name=>new File([Uint8Array.from(atob(png),c=>c.charCodeAt(0))],name,{type:'image/png'}));
    const event = new Event('paste',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'clipboardData',{value:{
      files, items:files.map(file=>({type:file.type,getAsFile:()=>file})),
      getData:type=>type==='text/html'?html:type==='text/plain'?plain:'',
    }});
    editor.view.dom.dispatchEvent(event);
  };
  await open('Mixed.md','首旧尾');
  editor.commands.setTextSelection({from:2,to:3});
  const html = '<p><strong>前文</strong><img src="cid:a" alt="图" title="样例"><em>后文</em></p>';
  paste(html,['one.png'],'前文后文');
  await until(()=>md().includes(';7note='), 'read mixed paste');
  check(editor.state.doc.textContent==='首前文后文尾' && displayed().length===1 &&
    displayed()[0].alt==='图' && displayed()[0].title==='样例' &&
    sel('.ProseMirror strong')?.textContent==='前文' && sel('.ProseMirror em')?.textContent==='后文', 'preserve rich text and replace only the image');
  cmd('undo');
  check(md()==='首旧尾', 'undo the entire mixed paste');
  cmd('redo');
  cmd('save');
  await until(async () => (await disk('Mixed.md')).includes('./Mixed.assets/'), 'extract the imported image from mixed content');
  const written = await disk('Mixed.md');
  check(!written.includes('cid:') && !written.includes(';7note=') && written.indexOf('前文')>0 &&
    written.indexOf('前文')<written.indexOf('Mixed.assets') && written.indexOf('Mixed.assets')<written.indexOf('后文'), 'mixed paste preserved in Markdown');
  await open('Two.md','abc');
  paste('<p>左<img src="cid:a">中<img src="cid:b">右</p>', ['A.png','B.png']);
  select(0);
  await wait(160);
  last();
  await until(()=>ordered(md()) && editor.state.doc.textContent==='abc左中右', 'mixed paste keeps file order and belongs to original tab');
  const original = editor.state.doc;
  paste(html,['one.png','two.png']);
  await wait(100);
  check(editor.state.doc===original && $('toast-text').textContent.includes('分别粘贴'), 'reject ambiguous image mapping without discarding text');
  paste('<p>前文<img>后文</p>',['one.png'],'前文后文');
  await wait(100);
  check(editor.state.doc===original, 'missing image position cannot erase clipboard text');
}
{
  const mouse = (node, type, clientX = 0) => node.dispatchEvent(new MouseEvent(type, {bubbles:true, cancelable:true, clientX}));
  const handle = () => sel('.image-handle-e');
  const width = () => editor.state.doc.firstChild.firstChild.attrs.width;
  const first = document.querySelectorAll('.tab-item').length;
  for (const [file,size] of [['one',150],['two',200]]) {
    await fixture({file:file+'.png',image:png});
    cmd('openFiles',[(await fixture({file:file+'.md',text:'<img src="'+file+'.png" width="'+size+'">'})).file]);
  }
  await until(() => displayed()[0]?.offsetWidth===200, 'second image loaded');
  mouse(handle(),'mousedown');
  mouse(window,'mousemove',90);
  check(displayed()[0].offsetWidth===290, 'image preview follows the drag');
  select(first);
  mouse(window,'mousemove',110);
  mouse(window,'mouseup',110);
  check(width()===150 && displayed()[0].offsetWidth===150 && !dirty() && !editor.can().undo(), 'reused image view does not resize another tab');
  last();
  check(width()===200 && displayed()[0].offsetWidth===200 && !dirty() && !editor.can().undo(), 'cancelled image drag leaves the original tab clean');
  mouse(handle(),'mousedown');
  mouse(window,'mousemove',40);
  mouse(window,'mouseup',40);
  check(width()===240, 'resize a single image');
  cmd('undo');
  check(width()===200, 'one undo restores width');
  mouse(handle(),'dblclick');
  check(width()===null, 'double click restores natural size');
  for (const text of ['![one](one.png)','<img src="two.png" width="1600">','<img src="one.png" width="50%">']) {
    cmd('openFiles',[(await fixture({file:'width'+checks+'.md',text})).file]);
    const initial = editor.state.doc;
    const style = displayed()[0].style.width;
    mouse(handle(),'mousedown');
    mouse(window,'mouseup');
    mouse(handle(),'mousedown');
    mouse(window,'mousemove',-35);
    mouse(window,'mousemove',0);
    mouse(window,'mouseup');
    check(editor.state.doc===initial && displayed()[0].style.width===style && !editor.can().undo(), 'no resize after click or return to start '+text);
  }
  const imageText = '<img src="one.png" width="50%">\n\n<img src="one.png" style="width:10em; border:none;">\n\n' +
    '<img src="one.png" width="11unknown">\n\n尾';
  const imageFile = 'relative-size.md';
  cmd('openFiles',[(await fixture({file:imageFile,text:imageText})).file]);
  const [percent, em, unknown] = displayed();
  await until(()=>unknown?.naturalWidth === 1,'relative image fixture loaded');
  const half = () => Math.abs(percent.offsetWidth - percent.closest('p').clientWidth/2) <= 1;
  check(half() && em.offsetWidth === 10 * parseFloat(getComputedStyle(em).fontSize) &&
    unknown.offsetWidth === 1, 'percent and em units resolve against text layout and unknown units stay automatic');
  const initialWidth = percent.offsetWidth;
  mouse(handle(),'mousedown');
  mouse(window,'mousemove',30);
  check(percent.offsetWidth === initialWidth + 30, 'percent resize preview uses the displayed width');
  mouse(window,'mouseup',30);
  check(width() === initialWidth + 30, 'explicit resize commits pixels');
  cmd('undo');
  check(width() === '50%' && half(), 'undo restores relative sizing');
  const secondHandle = document.querySelectorAll('.image-handle-e')[1];
  const pixels = em.offsetWidth + 25;
  mouse(secondHandle,'mousedown');
  mouse(window,'mousemove',25);
  mouse(window,'mouseup',25);
  cmd('save');
  await until(async () => (await disk(imageFile)) === imageText.replace('10em',pixels+'px') && !dirty(),
    'resize only the intended style while preserving the other image and declarations');
  cmd('undo');
  editor.commands.insertContentAt(editor.state.doc.content.size-1,'!');
  cmd('save');
  await until(async () => (await disk(imageFile)) === imageText+'!' && !dirty(), 'editing another paragraph preserves units after undo');
}
{
  cmd('syncPreferences', {ssh:{images:false, watch:false, reconnect:false}});
  select(0);
  cmd('toggleMode');
  const text = '![ok](./ok.svg)\n\n![retry](./retry.svg)\n\n尾';
  edit(text);
  cmd('toggleMode');
  const requests = async () => (await fixture({}, 'imageRequests')).map(url => new URL(url));
  const decoded = width => displayed().length === 2 && displayed().every(img => img.complete && img.naturalWidth === width);
  await until(() => decoded(1), 'a failed image recovers even with automatic refresh disabled');
  const first = (await requests()).filter(url => url.searchParams.get('host') === 'first');
  check(first.filter(url => url.searchParams.get('path') === '/ok.svg').length === 1 &&
    first.some(url => url.searchParams.get('path') === '/retry.svg' && url.searchParams.has('retry')),
    'only the failed image gets a fresh URL');
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, '!');
  const before = editor.state.doc, selection = editor.state.selection;
  await updateRemote({connection:'offline'});
  await until(() => sel('.active .tab-remote-badge.offline'), 'disconnected with an unsaved image note');
  await fixture({connection:'second'});
  $('btn-ssh-refresh').click();
  await until(() => decoded(2), 'same paths decode new bytes after a verified reconnect');
  check(displayed().every(img => new URL(img.src).searchParams.get('host') === 'second') &&
    editor.state.doc === before && editor.state.selection.eq(selection) && dirty(),
    'reconnect preserves document, cursor and pending edits');
  const urls = displayed().map(img => img.src);
  let checked = false;
  handler.postMessage = msg => {
    if (msg.action !== 'sshCheckFiles' || !msg.payload.images.length) return send(msg);
    checked = true;
    receive(msg.id,{ok:true,files:{},images:{'/ok.svg':{error:'temporary stat failure'}}});
  };
  try {
    cmd('syncPreferences',{ssh:{images:true,watch:false,reconnect:false}});
    window.dispatchEvent(new Event('focus'));
    await until(() => checked, 'check active remote image versions');
    await wait(80);
    check(decoded(2) && displayed().every((img,i) => img.src === urls[i]),
      'a temporary stat error does not evict a valid image');
  } finally { handler.postMessage = send; }
  cmd('undo');
  check(md() === text, 'image recovery leaves the previous edit undoable');
  await updateRemote({connection:'other'});
  await until(() => sel('.active .tab-change') && displayed().every(img => !img.hasAttribute('src')),
    'a different identity cannot supply images to the old document');
  check((await requests()).every(url => ['first','second'].includes(url.searchParams.get('host'))),
    'no image request uses the offline placeholder or a different server');
}
return checks + ' image queue and move checks passed';
