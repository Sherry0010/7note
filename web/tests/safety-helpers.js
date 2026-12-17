// SafetyRunner provides a private session, a temporary file tree and a fake SSH host.
const $ = id => document.getElementById(id);
const sel = query => document.querySelector(query);
const cmd = (type, payload) => window.__sevenNoteCommand({ type, payload });
const wait = ms => fixture({ms},'wait');
const source = $('source-editor');
const edit = text => {
  source.value = text;
  source.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
};
let checks = 0;
const pending = new Map();
const receive = window.__sevenNoteReceive;
window.__sevenNoteReceive = (id, value, error) => {
  if (!pending.has(id)) return receive(id, value, error);
  pending.get(id)(value);
  pending.delete(id);
};
function fixture(payload = {}, action = 'fixture') {
  return new Promise(resolve => {
    const id = 'fixture-' + Math.random();
    pending.set(id, resolve);
    window.webkit.messageHandlers.sevenNote.postMessage({id, action, payload});
  });
}
function check(ok, label) {
  if (!ok) throw Error(label + ' / ' + [source.value.slice(0,80), $('toast-text')?.textContent, sel('dialog')?.textContent?.slice(0,150)].join(' / '));
  checks++;
  window.webkit.messageHandlers.sevenNote.postMessage({id:'progress', action:'progress', payload:{label}});
}
async function until(test, label) {
  for (let i = 0; i < 100; i++) {
    if (await test()) return check(true, label);
    await wait(30);
  }
  check(false, label);
}
const dirty = () => !!sel('.active .tab-dot');
const conflict = () => !!sel('.active .tab-change.conflict');
const prompt = () => $('ssh-change-dialog')?.open;
const select = i => cmd('selectTabIndex',i);
async function closeDialog(id) {
  const previous = $('ssh-change-dialog');
  $(id).click();
  await until(() => !previous.isConnected, 'dismiss dialog');
  await wait(60);
}
async function updateRemote(options) {
  await fixture(options);
  window.dispatchEvent(new Event('focus'));
  await wait(150);
}
