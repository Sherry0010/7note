// Executed as an async function in VersionRunner's isolated macOS WebKit context.
const $ = id => document.getElementById(id);
const cmd = (type, payload) => window.__sevenNoteCommand({ type, payload });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const versions = () => [...document.querySelectorAll('.vh-entry')].filter(el => el.dataset.versionId);
let checks = 0;
async function check(test, label) {
  for (let i = 0; i < 60; i++) {
    if (test()) { checks++; return; }
    await wait(30);
  }
  throw new Error(label + ' / ' + [$('toast-text'), $('version-list'), $('version-preview'), $('version-prompt')].map(e => e?.innerText?.slice(0, 150)).join(' '));
}
const source = $('source-editor');
const edit = text => {
  source.value = text;
  source.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
};
const history = () => $('btn-history').click();
const close = () => $('version-close').click();
const preview = () => $('version-preview')?.textContent;
// Fire the real per-document callbacks without waiting five minutes.
const timers = new Map();
const schedule = window.setTimeout.bind(window);
const clear = window.clearTimeout.bind(window);
let serial = -1;
window.setTimeout = (fn, ms, ...args) => {
  if (ms !== 300000) return schedule(fn, ms, ...args);
  timers.set(--serial, fn);
  return serial;
};
window.clearTimeout = id => { timers.delete(id); clear(id); };

cmd('openFiles', [{ filePath: path, title: 'Sample.md', content: '# 试验记录' }]);
cmd('toggleMode');
const firstVersion = '# 第一版\n\n结果 $x=3$，H<sub>2</sub>O，10<sup>6</sup>\n\n$$\n' +
  'x + '.repeat(48) + 'y \\tag*{A.12}\n$$';
edit(firstVersion);
history();
await check(() => versions().length === 2 && preview() === '试验记录', 'pre-edit snapshot');
$('version-create').click();
$('version-name').value = '评审稿';
$('version-note').value = '保留公式';
$('version-submit').click();
await check(() => versions()[0]?.textContent.includes('评审稿') && versions()[0].textContent.includes('保留公式'), 'named version');
await check(() => $('version-preview').querySelector('.math-inline .katex'), 'formula preview');
await check(() => {
  const block = $('version-preview').querySelector('.math-block');
  const tag = block?.querySelector('.katex-tag');
  return tag?.textContent === 'A.12' && block.scrollWidth > block.clientWidth &&
    tag.getBoundingClientRect().left > [...block.querySelectorAll('.katex-base')].at(-1).getBoundingClientRect().right;
}, 'history keeps a custom number clear of a long formula');
await check(() => $('version-preview').querySelector('sub')?.textContent === '2' &&
  $('version-preview').querySelector('sup')?.textContent === '6', 'scientific units in history');
$('version-source').click();
await check(() => preview() === firstVersion, 'exact Markdown');
cmd('undo');
await check(() => source.value === preview(), 'read-only modal');
close();
edit('中间内容');
edit('后台编辑的最新内容');
cmd('newTab');
edit('草稿一');
await check(() => timers.size === 2, 'independent deadlines');
const pending = [...timers.values()];
timers.clear();
pending.forEach(fn => fn());
cmd('quickBackup');
history();
await check(() => versions().length === 2 && preview() === '草稿一', 'quick version after auto');
await check(() => $('version-doc').options.length === 2, 'document chooser');
$('version-doc').selectedIndex = 1;
$('version-doc').dispatchEvent(new Event('change'));
await check(() => preview() === '后台编辑的最新内容' && $('version-restore').classList.contains('hidden'), 'cross-document view only');
close();
edit('![x](data:image/png;base64,QUJDREVGRw==)\n![y](./assets/y.png)');
cmd('quickBackup');
history();
await check(() => preview()?.includes('图片') && !$('version-preview').querySelector('img'), 'no image load');
$('version-source').click();
await check(() => preview() === '![x](about:blank#image-not-backed-up)\n![y](./assets/y.png)', 'no embedded image bytes');
close();
const sampleURI = 'data:image/png;base64,QUJDREVGRw==';
const examples = ['~~~md', '![example](' + sampleURI + ')', '~~~', '',
  '    <img src="' + sampleURI + '">', '', '示例 ' + sampleURI, '\x60![x](' + sampleURI + ')\x60',
  '[link](' + sampleURI + ')', '', '[unused]: ' + sampleURI].join('\n');
const mixedImages = uri => examples + '\n\n![x][pic]\n\n[pic]: <' + uri + '>\n\n<img src="' + uri +
  '">\n\n![bracket \x60]\x60](' + uri + ')';
edit(mixedImages(sampleURI) + '\n\n<img src=" ' + sampleURI + '">');
cmd('quickBackup');
history();
await check(() => versions().length === 4, 'mixed snapshot');
$('version-source').click();
const hidden = 'about:blank#image-not-backed-up';
await check(() => preview() === mixedImages(hidden) + '\n\n<img src="' + hidden + '">',
  'only image references are redacted, even when a code example has the identical URI');
close();
edit(examples);
cmd('quickBackup');
edit(examples + '\n改动');
history();
await check(() => versions().length === 5, 'code sample ready for restore');
$('version-source').click();
await check(() => preview() === examples, 'snapshot keeps code and prose intact');
$('version-restore').click();
$('version-confirm').click();
await check(() => !$('version-history').open && source.value === examples, 'code samples do not block restore');
cmd('selectTabIndex', 0);
$('toggle-autosave').click();
edit('恢复前的内容');
history();
await check(() => versions()[1]?.textContent.includes('评审稿'), 'manual version remains');
versions()[1].click();
await check(() => $('version-preview').querySelector('.katex'), 'history selection');
$('version-restore').click();
// Simulate a failed acknowledgement. A history failure must not replace the working copy.
const receive = window.__sevenNoteReceive;
window.__sevenNoteReceive = (id, result, error) => {
  if (result?.version?.kind === 'beforeRestore') error = 'Test failure';
  receive(id, result, error);
};
$('version-confirm').click();
await check(() => $('version-prompt').textContent.includes('Test failure') && source.value === '恢复前的内容', 'abort on backup failure');
window.__sevenNoteReceive = receive;
$('version-confirm').click();
await check(() => !$('version-history').open && source.value === firstVersion, 'restore to editor');
await check(() => $('backup-status').classList.contains('pending'), 'pause writeback');
edit('恢复后继续编辑');
await wait(1650);
history();
await check(() => versions()[0]?.textContent.includes('已恢复') && versions()[1]?.textContent.includes('恢复前'), 'recovery pair');
versions()[1].click();
await check(() => preview() === '恢复前的内容', 'preserved previous contents');
$('version-copy').click();
await check(() => source.value === '恢复前的内容' && document.querySelectorAll('.tab-item').length === 3, 'open independent copy');
cmd('openSettings');
document.querySelector('[data-settings-tab="backup"]').click();
await check(() => $('backup-minutes').value === '5' && $('backup-remote').checked && $('backup-drafts').checked, 'default settings');
$('backup-auto').click();
await check(() => $('backup-minutes').disabled && timers.size === 0, 'cancel scheduled backups');
$('backup-auto').click();
$('backup-minutes').value = '15';
$('backup-minutes').dispatchEvent(new Event('change'));
await check(() => $('backup-minutes').value === '15' && timers.size === 0, 'reschedule at custom interval');
$('btn-settings-close').click();
edit('退出前的内容');

// Exercise both native writes using the same rendered edit.
cmd('openFiles', [{ filePath: path + '.blank.md', title: 'Blank.md', revision: 'missing', content: '甲乙' }]);
cmd('toggleMode');
const editor = document.querySelector('.ProseMirror').editor;
editor.commands.setTextSelection(2);
for (let i = 0; i < 3; i++) editor.commands.splitBlock();
await check(() => document.querySelector('.tab-item.active .tab-dot'), 'pending blank paragraphs');
cmd('save');
await check(() => !document.querySelector('.tab-item.active .tab-dot'), 'save blank paragraphs');
cmd('quickBackup');
history();
await check(() => versions().length === 2 && $('version-preview').querySelectorAll('p > br').length === 2, 'two empty paragraphs in preview');
$('version-source').click();
await check(() => preview() === '甲' + '\n'.repeat(6) + '乙', 'empty paragraphs in snapshot source');
close();
cmd('toggleMode');
cmd('closeTab');
await check(() => document.querySelectorAll('.tab-item').length === 3 && source.value === '退出前的内容', 'return to draft');
// The tab bar updates before the native session commit releases the close lock.
await check(() => {
  cmd('selectTabIndex', 0);
  return source.value === '恢复后继续编辑';
}, 'select original after close commit');
history();
const legacy = () => versions().find(button => button.textContent.includes('旧格式'));
await check(legacy, 'old snapshot available');
legacy().click();
await check(() => preview() === '旧稿末尾' && $('version-preview').querySelectorAll('p > br').length === 2, 'legacy preview');
$('version-restore').click();
$('version-confirm').click();
await check(() => !$('version-history').open && source.value === '旧稿' + '\n'.repeat(6) + '末尾', 'restore legacy blanks');
return checks + ' version UI checks passed';
