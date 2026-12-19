// SafetyRunner supplies the channel changes. Hold just the replies whose order matters.
cmd('toggleMode');
await until(() => source.value === 'remote0', 'verified SSH note loaded');
const native = window.webkit.messageHandlers.sevenNote;
const forward = native.postMessage.bind(native);
const backups = [];
const reply = (id, value, error) => queueMicrotask(() => receive(id, value, error));
let pendingList, pendingInitial, holdInitial = true, openingOther = false;
native.postMessage = message => {
  const { action, payload, id } = message;
  if (action === 'versions' && payload.key.startsWith('ssh:')) {
    backups.push(payload);
    if (holdInitial && payload.kind === 'initial') {
      pendingInitial = id;
      holdInitial = false;
    } else reply(id, {version: {kind:payload.kind,createdAt:Date.now()}});
    return;
  }
  if (action === 'sshListHosts' && !pendingList) {
    pendingList = id;
    return;
  }
  if (openingOther && payload?.hostId === 'other') {
    if (action === 'sshListDir') return reply(id, {ok:true,path:'/',entries:[{name:'Remote.md',path:'/Remote.md'}]});
    if (action === 'sshReadFile') return reply(id, {ok:true,content:'server B',revision:'B'});
    if (action === 'sshCheckFiles') return reply(id, {ok:true,files:{'/Remote.md':{revision:'B'}},images:{}});
  }
  forward(message);
};
const settings = backupPath => cmd('syncPreferences', {backup:{auto:true,initial:true,remote:true,backupPath}});
settings('~/A');
edit('edit on original server');
await until(() => pendingInitial && backups[0].kind === 'initial', 'initial backup in flight');
$('btn-ssh-refresh').click();
await until(() => pendingList, 'host list with original channel pending');
await updateRemote({connection:'offline'});
await until(() => sel('.active .tab-remote-badge.offline'), 'channel lost before backup failure');
reply(pendingInitial, null, 'connection lost');
await updateRemote({connection:'other'});
const blocked = () => sel('.active .tab-change')?.title.includes('身份');
await until(blocked, 'alias now points to another identity');
reply(pendingList, [{id:'alias',alias:'alias',connected:true,identity:'original',connectionId:'first'}]);
await wait(100);
check(blocked() && sel('.active .tab-remote-badge').title.includes('身份'), 'late host list cannot rebind or mislabel blocked tab');
check(backups.length === 1, 'never retry original on another server');
settings('~/B');
await updateRemote({connection:'second'});
await until(() => !blocked() && !sel('.active .tab-remote-badge.offline'), 'same server, new channel');
check(backups.length === 1, 'never forward pending original to a different folder');
settings('~/A');
await updateRemote({connection:'third'});
await until(() => backups.length === 2, 'retry original after reconnect');
check(backups[1].kind === 'initial' && backups[1].content === 'remote0' &&
  backups[1].backupPath === '~/A' && backups[1].key === 'ssh:third:/Remote.md', 'retry uses original bytes and verified channel');

await updateRemote({remote:'external edit'});
await until(prompt, 'conflict after reconnect');
await closeDialog('ssh-change-keep');
cmd('save');
await until(() => $('ssh-change-overwrite'), 'confirm server overwrite');
await fixture({hold:'sshReadFile'});
await closeDialog('ssh-change-overwrite');
await until(async () => (await fixture()).held, 'reading server original');
settings('~/B');
await fixture({release:true});
await until(() => $('toast-text').textContent.includes('备份设置'), 'backup settings changed while reading');
check(backups.length === 2 && (await fixture()).writes === 0 && dirty(), 'no snapshot in new folder and no overwrite');

async function editNewRevision(text) {
  if (!prompt()) sel('.active .tab-change').click();
  await until(prompt, 'reopen conflict to load latest revision');
  await closeDialog('ssh-change-reload');
  await until(() => source.value === text && !dirty(), 'start from ' + text);
  holdInitial = true;
  edit('new edit');
  await until(() => !holdInitial && backups.at(-1).content === text, 'hold original ' + text);
}
await editNewRevision('external edit');
reply(pendingInitial, null, 'backup failed before disconnect');
await until(() => $('backup-status').classList.contains('failed'), 'first failure reported before disconnect');
await updateRemote({connection:'fourth'});
await until(() => backups.at(-1).key === 'ssh:fourth:/Remote.md' && backups.at(-1).content === 'external edit',
  'failure before disconnect also retries');
await updateRemote({remote:'newer original'});
await until(prompt, 'conflict before late failure');
await editNewRevision('newer original');
await updateRemote({connection:'fifth'});
await until(() => backups.at(-1).key === 'ssh:fifth:/Remote.md' && backups.at(-1).content === 'newer original',
  'reconnect retries even before old failure reply');
const count = backups.length;
reply(pendingInitial, null, 'late failure');
await updateRemote({connection:'sixth'});
await until(() => $('backup-status').classList.contains('failed') === false, 'late failure cannot undo newer success');
check(backups.length === count, 'successful retry is not repeated');

// Only the last explicit save should follow an in-flight write, with its own bytes.
const requests = [];
const pass = native.postMessage;
let release;
native.postMessage = msg => {
  if (msg.action !== 'sshWriteFile') return pass(msg);
  requests.push(msg.payload);
  release = () => { release = null; pass(msg); };
};
cmd('syncPreferences',{backup:{remote:true,backupPath:'~/A',onSave:true,initial:false}});
edit('first save');
cmd('save');
await until(() => release, 'hold first SSH save');
edit('superseded save');
cmd('save');
edit('second save');
cmd('save');
edit('not requested');
const closing = window.__sevenNoteClose('inspect','overlap','cancel');
let finished = false;
closing.then(() => { finished = true; });
release();
await until(() => release, 'saved revision feeds next SSH request');
check(!finished && requests.length === 2 && requests[1].content === 'second save' &&
  requests[1].expectedRevision === 'first save', 'wait for latest requested SSH save during close');
release();
const pendingClose = await closing;
check(pendingClose.ok && pendingClose.dirty.length === 1 && dirty() && source.value === 'not requested' &&
  (await fixture()).remote === 'second save' && backups.at(-1).content === 'second save' &&
  !$('toast-text').textContent.includes('已写回远端'), 'SSH keeps newer unsaved text, backs up only submitted bytes and avoids misleading success');
await window.__sevenNoteClose('cancel','overlap','cancel');
edit('old host write');
cmd('save');
await until(() => release, 'hold SSH write before channel change');
edit('queued on old host');
cmd('save');
openingOther = true;
await updateRemote({connection:'other'});
await until(blocked, 'old tab remains blocked');
release();
await wait(120);
check(requests.length === 3 && dirty() && (await fixture()).remote === 'second save', 'never send a queued revision after channel replacement');
native.postMessage = pass;
$('btn-ssh-host-picker').click();
await until(() => sel('.ssh-host-row'), 'new server in host picker');
sel('.ssh-host-row').click();
await until(() => sel('.ssh-tree-item'), 'list same path on new server');
sel('.ssh-tree-item').click();
await until(() => source.value === 'server B', 'open same path separately');
edit('edit on server B');
const inspection = await window.__sevenNoteClose('inspect','same-path','cancel');
check(inspection.ok && inspection.dirty.length === 2 && inspection.dirty[0].path !== inspection.dirty[1].path,
  'close summary distinguishes identities behind the same alias and path');
await window.__sevenNoteClose('cancel','same-path','cancel');
await until(dirty, 'edited tab repaints before opening modal');

// WKWebView may suppress window.prompt. Exercise the actual modal, form and bridge.
const dialog = $('ssh-new-dialog'), input = $('ssh-new-name');
const create = sel('#ssh-new-dialog button[type="submit"]');
const creates = [];
let created = false, readCreated = 0, refreshed = false;
let baseline;
const legacyWrites = [];
native.postMessage = msg => {
  const {action, payload, id} = msg;
  if (action === 'sshCreateFile') { creates.push(msg); return; }
  if (created && payload?.hostId === 'other') {
    if (action === 'sshListDir') {
      refreshed = true;
      return reply(id, {ok:true,path:'/',entries:[{name:'测试.md',path:'/测试.md'}]});
    }
    if (action === 'sshReadFile' && payload.path === '/测试.md') {
      readCreated++;
      if (readCreated === 1) return reply(id, {ok:true,content:''});
      baseline = id;
      return;
    }
    if (action === 'sshWriteFile' && payload.path === '/测试.md') {
      legacyWrites.push(payload);
      return reply(id, {saved:true,revision:payload.content});
    }
  }
  pass(msg);
};
const launch = async () => {
  $('btn-ssh-new-md').click();
  await until(() => dialog.open, 'show new SSH file form');
};
{
  const normal = native.postMessage;
  native.postMessage = msg => msg.action === 'sshListDir'
    ? reply(msg.id, {ok:true,path:'',entries:[{name:'unrelated.md',path:'/unrelated.md'}]}) : normal(msg);
  $('btn-ssh-refresh').click();
  await until(() => $('ssh-path-bar').classList.contains('hidden') && !sel('.ssh-tree-item'), 'invalid SSH path clears the listing');
  $('btn-ssh-new-md').click();
  check(!dialog.open, 'cannot create from an unverified listing');
  native.postMessage = normal;
  $('btn-ssh-refresh').click();
  await until(() => !$('ssh-path-bar').classList.contains('hidden') && sel('.ssh-tree-item'), 'valid directory restores browsing');
}
await launch();
select(0);
cmd('save');
check(source.value === 'edit on server B' && dirty() && input.value === 'untitled.md' &&
  $('ssh-new-location').textContent.includes('alias'), 'new-file dialog protects underlying note from menu shortcuts');
$('ssh-new-cancel').click();
await wait(80);
check(!dialog.open && !creates.length, 'cancel avoids any SSH create');
await launch();
for (const invalid of ['  ', '../escape']) {
  input.value = invalid;
  create.click();
  check(dialog.open && !creates.length && $('ssh-new-error').textContent, 'reject invalid name ' + invalid);
}
input.value = 'Remote.md';
create.click();
create.click();
check(creates.length === 1 && creates[0].payload.hostId === 'other' &&
  creates[0].payload.dirPath === '/', 'create only once in selected location');
reply(creates[0].id, {ok:false,error:'同名文件已存在'});
await until(() => dialog.open && $('ssh-new-error').textContent.includes('同名'), 'show collision and allow retry');
input.value = ' 测试 ';
create.click();
check(creates.length === 2 && creates[1].payload.fileName === '测试', 'submit trimmed name for automatic .md suffix');
created = true;
reply(creates[1].id, {ok:true,remotePath:'/测试.md',title:'测试.md'});
await until(() => !dialog.open && refreshed && readCreated === 1 && source.value === '' &&
  !dirty() && sel('.active.tab-item').title.includes('测试.md'), 'refresh directory and open created document');
await wait(80);
// The initial read omitted a revision, as in older sessions.
edit('first legacy');
cmd('save');
await until(() => baseline, 'hold SSH baseline check');
edit('second legacy');
cmd('save');
edit('unrequested legacy');
reply(baseline, {ok:true,content:'',revision:'empty'});
await until(() => legacyWrites.length === 2 && legacyWrites[0].expectedRevision === 'empty' &&
  legacyWrites[1].expectedRevision === 'first legacy' && legacyWrites[1].content === 'second legacy' &&
  dirty() && source.value === 'unrequested legacy', 'retain requested SSH revision across baseline check');
await launch();
await updateRemote({connection:'seventh'});
await until(blocked, 'connection changed with new-file modal open');
create.click();
await until(() => !dialog.open && creates.length === 2, 'stale modal cannot create on replacement server');
await wait(80);
await launch();
create.click();
check(creates.length === 3 && creates[2].payload.hostId === 'seventh', 'fresh modal uses replacement channel');
await updateRemote({connection:'other'});
reply(creates[2].id, {ok:true,remotePath:'/stale.md',title:'stale.md'});
await until(() => !dialog.open, 'dismiss stale creation result');
check(sel('.active.tab-item').title.includes('测试.md'), 'do not open stale result on a different server');
let disconnected = false, allowDelete = false, profileSaves = 0;
native.postMessage = msg => {
  const {action,id} = msg;
  if (action === 'sshSaveHost') { profileSaves++; return reply(id,{ok:false}); }
  if (action === 'sshTogglePin') return reply(id,{ok:false});
  if (action === 'sshDisconnect') { disconnected = true; return reply(id,true); }
  if (action === 'sshListHosts') return disconnected
    ? reply(id,[{id:'alias',alias:'alias',source:'custom',connected:false}])
    : reply(id,null,'unreadable profile store');
  if (action === 'sshRemoveHost') return reply(id,{ok:allowDelete,hosts:[]});
  pass(msg);
};
$('btn-ssh-add').click();
$('ssh-in-alias').value = 'Demo';
$('ssh-in-host').value = 'example.invalid';
$('ssh-in-user').value = 'demo';
sel('#ssh-add-form [type=submit]').click();
await until(() => profileSaves === 1 && $('ssh-modal-title').textContent.includes('未能保存主机'), 'show failed profile save in the form');
check($('ssh-modal-overlay').open && $('ssh-in-alias').value === 'Demo', 'preserve host fields on failure');
$('btn-ssh-add-cancel').click();
await until(() => !$('ssh-path-bar').classList.contains('hidden'), 'active directory ready before pinning');
const pins = $('ssh-pins-row').textContent;
$('btn-ssh-pin-cur').click();
await until(() => $('toast-text').textContent.includes('未能更新收藏目录') && $('ssh-pins-row').textContent === pins, 'failed bookmark write keeps previous pins');
$('btn-ssh-host-picker').click();
const menuOpen = () => !$('ssh-host-popover').classList.contains('hidden');
await until(() => menuOpen() && $('toast-text').textContent.includes('ssh_hosts.json') && sel('.ssh-host-row .ssh-row-btn'),
  'list failure keeps previous hosts and explains the error');
sel('.ssh-host-row .ssh-row-btn').click();
await until(() => disconnected && $('ssh-path-bar').classList.contains('hidden') && !$('ssh-cur-path').title &&
  !sel('.ssh-tree-item') && $('ssh-pins-row').classList.contains('hidden'), 'disconnect clears the directory and pins');
$('btn-ssh-host-picker').click();
await until(() => menuOpen() && sel('.ssh-host-row .ssh-row-btn'), 'show disconnected custom host');
sel('.ssh-host-row .ssh-row-btn').click();
await until(() => $('toast-text').textContent.includes('未能删除主机') && sel('.ssh-host-row .ssh-row-btn:not(:disabled)'), 'failed delete keeps host available');
allowDelete = true;
sel('.ssh-host-row .ssh-row-btn').click();
await until(() => !sel('.ssh-host-row') && $('ssh-path-bar').classList.contains('hidden'), 'confirmed delete removes host without reopening its directory');
native.postMessage = pass;
return checks + ' SSH race checks passed';
