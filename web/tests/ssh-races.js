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
    if (action === 'sshListDir') return reply(id, {ok:true,path:'~',entries:[{name:'Remote.md',path:'/Remote.md'}]});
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

openingOther = true;
await updateRemote({connection:'other'});
await until(blocked, 'old tab remains blocked');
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
return checks + ' SSH race checks passed';
