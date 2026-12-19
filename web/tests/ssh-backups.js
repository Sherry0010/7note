// Cross-window changes arriving while another operation is blocked.
cmd('toggleMode');
await until(() => source.value === 'remote0', 'loaded original');
const native = window.webkit.messageHandlers.sevenNote;
const send = native.postMessage.bind(native);
const writes = [];
let hold, held, failAuto = false, failInitial = false, disconnected = false, health;
const version = {kind:'manual', id:'v1', name:'Sample', createdAt:Date.now(), bytes:3};
const update = (backupPath, changes = {}) => cmd('syncPreferences', {backup:{backupPath, ...changes}});
const handle = msg => {
  const {action, payload:p, id} = msg;
  const reply = (data, error) => queueMicrotask(() => receive(id,data,error));
  if (disconnected && action === 'sshListHosts') {
    return reply([{id:'alias', alias:'alias', source:'custom', connected:false}]);
  }
  if (disconnected && action === 'sshHealth') { health = reply; return; }
  if (action !== 'versions' || !p.key.startsWith('ssh:')) return send(msg);
  if (p.op === 'list') return reply({versions:[version]});
  if (p.op === 'read') return reply({content:'original-from-A'});
  if (p.op === 'documents') return reply({documents:[]});
  writes.push(p);
  if (hold === p.kind) { held = reply; hold = ''; return; }
  if (failAuto && p.kind === 'auto') return reply(null, 'auto failed');
  if (failInitial && p.kind === 'initial') return reply(null, 'original failed');
  if (p.before) return reply({version:{...version,kind:p.kind,createdAt:p.before-3600000}, latest:version});
  reply({version:{...version,kind:p.kind}});
};
native.postMessage = msg => msg.action === 'broadcastPrefs' ? receive(msg.id,false) : send(msg);
$('toggle-autosave').click();
await until(() => $('toast-text').textContent.includes('设置保存失败'), 'preference write failure reported');
$('toggle-autosave').click();
await wait(50);
native.postMessage = handle;
update('~/A');
cmd('showVersionHistory');
await until(() => $('version-preview')?.textContent === 'original-from-A','select SSH snapshot in A');
$('version-restore').click();
hold = 'beforeRestore';
$('version-confirm').click();
await until(() => held,'protect current text in A');
update('~/B');
held({version});
await wait(120);
check(source.value === 'remote0' && !writes.some(p => p.kind === 'restore'),'path change aborts restore before writing B');
$('version-cancel')?.click();
$('version-close')?.click();

cmd('newTab');
await fixture({hold:'saveSession'});
cmd('closeTab');
await until(async () => document.body.inert && (await fixture()).held,'freeze session commit');
update('~/A');
cmd('syncPreferences',{autoReload:true});
await fixture({release:true});
await until(() => !document.body.inert && source.value === 'remote0','session thaw');
cmd('syncPreferences',{autoReload:false});
$('btn-ssh-host-picker').click();
await until(() => sel('.ssh-host-row'),'pick host for refresh');
sel('.ssh-host-row').click();
await until(() => $('ssh-cur-path').title === '/private/A','active remote sidebar');
writes.length=0;
held = null;
hold = 'initial';
edit('discardable edit');
await until(() => held,'initial pending');
check(writes[0].backupPath === '~/A','backup preference received during freeze');
$('btn-ssh-refresh').click();
$('btn-ssh-refresh').click();
await wait(120);
check(writes.length === 1,'no duplicate backups on refresh');
const close = (phase, token) => window.__sevenNoteClose(phase,token,'discard');
check((await close('inspect','scope')).ok, 'inspect before setting change');
const applying = close('apply','scope');
await wait(50);
update('~/B', {auto:false,onClose:false});
held({version});
const applied = await applying;
check(applied.ok && writes.length === 1,'no automatic upload to changed or disabled directory on discard');
await close('cancel','scope');

async function nextEdit(text) {
  await updateRemote({remote:text});
  await until(prompt, 'reload for next edit');
  await closeDialog('ssh-change-reload');
  await until(() => source.value === text,'new baseline');
  writes.length = 0;
  edit('unsaved ' + text);
}
update('~/A');
hold = 'initial';
held = null;
await nextEdit('directory');
await until(() => held, 'initial pending in original directory');
check((await close('inspect','path')).ok, 'inspect before switching directories');
const pathResult = close('apply','path');
await wait(50);
const realClock = Date.now;
Date.now = () => realClock()+61_000;
update('~/B', {minutes:1});
await wait(120);
Date.now = realClock;
held({version});
const changedPath = await pathResult;
check(changedPath.ok && changedPath.warning && writes.length === 1 && writes[0].backupPath === '~/A',
  'directory switch does not redirect an approved close backup');
await close('cancel','path');

// Allow a save to reach SSH, but change the backup folder while it waits.
update('~/A', {initial:false, onSave:true});
await nextEdit('close-save');
const closeSave = phase => window.__sevenNoteClose(phase,'closing-save','save');
check((await closeSave('inspect')).ok, 'save in A approved before the directory switch');
let releaseWrite;
native.postMessage = msg => {
  if (msg.action === 'sshWriteFile') releaseWrite = () => send(msg);
  else handle(msg);
};
const saving = closeSave('apply');
await until(() => releaseWrite, 'pause close during SSH write');
update('~/B', {initial:false, onSave:true});
releaseWrite();
const saved = await saving;
native.postMessage = handle;
check(saved.ok && saved.warning && writes.length === 0 &&
  (await fixture()).remote === 'unsaved close-save', 'save original without redirecting onSave backup to B');
await closeSave('cancel');

update('~/A', {initial:false});
await nextEdit('resume');
check((await close('inspect','resume')).ok, 'pause only this close scope');
Date.now = () => realClock()+61_000;
update('~/A',{minutes:1,initial:false});
await wait(100);
check(!writes.length, 'expired automatic backup waits while deciding');
await window.__sevenNoteClose('cancel','resume','cancel');
Date.now = realClock;
await until(() => writes.length === 1 && writes[0].content === 'unsaved resume', 'cancel resumes original deadline');

update('~/A');
failInitial = true;
await nextEdit('two');
await until(() => $('backup-status').classList.contains('failed'),'initial failure visible');
check((await close('inspect','fail')).ok, 'inspect after failure');
const failed = await close('apply','fail');
check(failed.ok && failed.warning && writes.some(p=>p.kind === 'auto' && p.content === 'unsaved two'),
  'retry failure still allows latest contents to be backed up');
await close('cancel','fail');

failInitial = false;
const now = Date.now;
{
  update('~/A', {count:1});
  failInitial = true;
  await nextEdit('limited');
  await until(() => $('backup-status').classList.contains('failed'), 'original failed before reconnect');
  failInitial = false;
  held = null;
  hold = 'initial';
  await updateRemote({connection:'limited'});
  await until(() => held, 'retry restricted original');
  held({skipped:true, stored:false});
  await until(() => $('backup-status').title.includes('上限'), 'retention refusal remains visible');
  update('~/A', {count:100});
  await updateRemote({connection:'recovered'});
  await until(() => writes.length === 3 && writes[2].content === 'limited' &&
    !$('backup-status').classList.contains('failed'), 'preserved original retries after the limit changes');
}
for (const count of [1,2,100]) {
  update('~/A', {count});
  failInitial = true;
  await nextEdit('order' + count);
  await until(() => writes[0]?.kind === 'initial', 'initial request at count ' + count);
  Date.now = () => now()+61_000;
  update('~/A', {count, minutes:1});
  await until(() => writes[1]?.kind === 'auto', 'timer backed up edits before retry');
  Date.now = now;
  failInitial = false;
  if (count === 100) {
    update('~/B');
    update('~/A', {count});
    await updateRemote({connection:'order-reconnect'});
    await until(() => writes[2]?.kind === 'initial', 'retry after switching back and reconnecting');
    check(writes[2].before === version.createdAt && writes[2].backupPath === '~/A' &&
      writes[2].key === 'ssh:order-reconnect:/Remote.md', 'order anchor belongs to the original directory');
    check($('backup-status').title === new Date(version.createdAt).toLocaleString(), 'latest status survives backfill');
    continue;
  }
  const token = 'order' + count;
  check((await close('inspect',token)).ok, 'inspect late original');
  const retried = await close('apply',token);
  check(retried.ok && !retried.warning && writes.length === 3 && writes[2].kind === 'initial' && writes[2].retry &&
    writes[2].before === version.createdAt && writes[2].limits.count === count, 'original inserted behind successful auto ' + count);
  check($('backup-status').title === new Date(version.createdAt).toLocaleString(), 'keep latest status after retry');
  await close('cancel',token);
}
update('~/A', {count:1});
failInitial = true;
await nextEdit('flight');
await until(() => writes[0]?.kind === 'initial', 'initial failed before delayed auto');
held = null;
hold = 'auto';
Date.now = () => now()+61_000;
update('~/A', {minutes:1, count:1});
await until(() => held, 'hold automatic snapshot reply');
Date.now = now;
failInitial = false;
$('btn-ssh-refresh').click();
await wait(150);
check(writes.length === 2, 'refresh cannot resend original while edited snapshot is in flight');
held({version:{...version, kind:'auto'}});
await updateRemote({connection:'retry-after-auto'});
await until(() => writes[2]?.retry && writes[2].before === version.createdAt, 'retry original behind acknowledged edits');

update('~/A', {initial:false, onSave:true});
failAuto = true;
await nextEdit('manual');
cmd('save');
await until(() => writes[0]?.kind === 'auto' && !dirty(), 'saved note with failed automatic snapshot');
failAuto = false;
edit('newest manual');
held = null;
hold = 'manual';
cmd('quickBackup');
await until(() => held && writes[1]?.kind === 'manual', 'manual snapshot of newer edits');
$('btn-ssh-refresh').click();
await wait(150);
check(writes.length === 2, 'older automatic retry waits for newer manual snapshot');
held({version});
check((await close('inspect','manual')).ok, 'inspect after successful manual backup');
const afterManual = await close('apply','manual');
check(afterManual.ok && !afterManual.warning && writes.length === 2, 'do not append failed older auto after manual');
await close('cancel','manual');

for (const stale of [true, false]) {
  failAuto = true;
  await nextEdit('failed-auto-' + stale);
  cmd('save');
  await until(() => writes[0]?.kind === 'auto' && !dirty(), 'auto snapshot failed before reconnect');
  failAuto = false;
  if (stale) edit('later edits');
  await updateRemote({connection:'auto-retry-' + stale});
  await until(() => writes[1]?.kind === 'auto', 'retry automatic snapshot after reconnect');
  check(!!writes[1].retry === stale && writes[1].content === writes[0].content,
    'only superseded automatic snapshots must be inserted behind newer versions');
}
update('~/A');
held = null;
hold = 'initial';
await nextEdit('three');
await until(() => held,'hang before disconnect');
await updateRemote({connection:'offline'});
await until(() => sel('.active .tab-remote-badge.offline'),'offline before result');
held(null, 'initial interrupted');
await until(() => $('backup-status').classList.contains('failed'),'unresolved initial failure not lost offline');
update('~/A',{initial:false});
await updateRemote({connection:'second'});
await until(() => !sel('.active .tab-remote-badge.offline'),'same server back');
await wait(120);
check(writes.length === 1,'disabled original backup is not retried');
disconnected = true;
$('btn-ssh-host-picker').click();
await until(() => health,'inconsistent list triggers immediate check');
check(!sel('.ssh-host-row button[title="删除主机"]'), 'no delete action while verifying a disconnect');
health({connected:false,manualDisconnect:true});
await until(() => !sel('.ssh-host-tag.connected') && sel('.active .tab-remote-badge.offline'),'offline state and actions consistent');
return checks + ' SSH backup policy checks passed';
