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
await open('retry.md');
const c = delayed('A');
cmd('save');
const d = delayed('B');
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
return checks + ' image queue and move checks passed';
