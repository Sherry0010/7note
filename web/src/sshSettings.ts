import type { AppLanguage } from './types';
import { bindSettingsControls, settingsControl } from './settingsControls';

export const sshDefaults = {
  reconnect: true, healthSeconds: 10,
  watch: true, activeSeconds: 2, backgroundSeconds: 5,
  images: true, imageSeconds: 3,
};
export type SSHSettings = typeof sshDefaults;

export function renderSSHSettings(
  language: AppLanguage, settings: SSHSettings, update: (change: Partial<SSHSettings>) => void,
): void {
  const t = (zh: string, en: string) => language === 'en' ? en : zh;
  const row = (key: keyof SSHSettings, title: string, description = '') =>
    settingsControl('ssh-' + key, title, description, typeof sshDefaults[key] === 'number' ? t('秒', 's') : '', 3600);
  const pane = document.getElementById('ssh-settings')!;
  pane.innerHTML = `
    <div class="setting-block">
      <div class="setting-block-title">${t('连接管理', 'Connection')}</div>
      <div class="setting-card">
        ${row('reconnect', t('意外断开后自动重连', 'Reconnect after a connection loss'))}
        ${row('healthSeconds', t('连接检查间隔', 'Check connection every'))}
      </div>
    </div>
    <div class="setting-block">
      <div class="setting-block-title">${t('文件监听', 'File monitoring')}</div>
      <div class="setting-card">
        ${row('watch', t('检测远程文件的外部修改', 'Watch for external changes'),
          t('当前标签按文件设置处理，后台标签只显示标记。', 'Use the shared reload setting. Mark changes on background tabs.'))}
        ${row('activeSeconds', t('当前标签检查间隔', 'Check the active tab every'))}
        ${row('backgroundSeconds', t('后台标签检查间隔', 'Check background tabs every'))}
      </div>
    </div>
    <div class="setting-block">
      <div class="setting-block-title">${t('图片刷新', 'Image refresh')}</div>
      <div class="setting-card">
        ${row('images', t('自动刷新远程图片', 'Refresh remote images automatically'),
          t('只更新当前文档中发生变化的图片，保留光标和编辑记录。', 'Update changed images in the active note while keeping the cursor and undo history.'))}
        ${row('imageSeconds', t('图片检查间隔', 'Check images every'))}
      </div>
    </div>`;
  const disabled = settings.watch ? [] : ['activeSeconds', 'backgroundSeconds'];
  if (!settings.images) disabled.push('imageSeconds');
  bindSettingsControls('ssh-', settings, update, disabled);
}

type Choice = 'reload' | 'keep' | 'overwrite' | 'saveAs';

export function askExternalChange(options: {
  title: string;
  host: string;
  local?: boolean;
  targetOnly?: boolean;
  mtime?: number;
  dirty: boolean;
  onSave: boolean;
  backup: boolean;
  language: AppLanguage;
}): Promise<Choice> {
  if (document.getElementById('ssh-change-dialog')) return Promise.resolve('keep');
  const { title, host, mtime, dirty, onSave, backup, language } = options;
  const t = (zh: string, en: string) => language === 'en' ? en : zh;
  const conflict = dirty || onSave;
  const heading = conflict ? t('文件存在编辑冲突', 'Conflicting changes') : t('文件已被外部修改', 'File changed externally');
  const details = [];
  if (options.local) {
    if (dirty && !options.targetOnly) details.push(t('重新载入前会备份未保存的正文。', 'Your edits will be backed up before reloading.'));
    if (onSave) details.push(t('覆盖保存前会备份磁盘上的原文。', 'The disk version will be backed up before overwriting.'));
  } else if (dirty) {
    details.push(backup
      ? t('重新载入前，会将未保存的修改备份到服务器。', 'Your edits will be backed up on the server before reloading.')
      : t('SSH 备份已关闭，重新载入将丢弃未保存的修改。', 'SSH backups are off. Reloading will discard unsaved edits.'));
  }
  if (!options.local && onSave) {
    details.push(backup
      ? t('覆盖保存前，会备份服务器上的当前版本。', 'The current server version will be backed up before overwriting.')
      : t('覆盖保存会替换服务器上的文件，不会创建备份。', 'Overwriting will replace the server file without a backup.'));
  }
  const keepText = onSave ? t('取消', 'Cancel') : dirty ? t('继续编辑', 'Keep editing') : t('暂不载入', 'Not now');
  const dialog = document.createElement('dialog');
  dialog.id = 'ssh-change-dialog';
  dialog.setAttribute('aria-labelledby', 'ssh-change-heading');
  dialog.setAttribute('aria-describedby', 'ssh-change-file ssh-change-info');
  dialog.innerHTML = `
    <h2 id="ssh-change-heading">
      <span class="${conflict ? 'conflict' : 'external'}" aria-hidden="true">${conflict ? '⚠' : '↻'}</span>
      ${heading}
    </h2>
    <div id="ssh-change-file"><strong></strong><small></small></div>
    <div id="ssh-change-info">
      <p>${options.targetOnly ? t('目标位置已有文件。是否覆盖？', 'A file already exists here. Replace it?') :
        options.local && onSave ? t('磁盘上的文件已经更改。请选择要保留的版本。', 'The file changed on disk. Choose the version to keep.') : onSave
        ? t('服务器上的文件已经更改。请选择要保留的内容。', 'The file has changed on the server. Choose which version to keep.')
        : options.local ? t('磁盘文件已被外部修改，是否重新载入？', 'The file changed on disk. Reload it?')
        : t('服务器文件已被外部修改，是否重新载入？', 'The file changed on the server. Reload it?')}</p>
      ${details.map(line => `<p>${line}</p>`).join('')}
    </div>
    <footer>
      <button class="pill-btn" id="ssh-change-keep" autofocus>${keepText}</button>
      ${options.local && onSave && !options.targetOnly ? '<button class="pill-btn" id="change-save-as">' + t('另存为…', 'Save As…') + '</button>' : ''}
      <button class="pill-btn primary" id="ssh-change-reload" ${options.targetOnly ? 'hidden' : ''}>${t('重新载入', 'Reload')}</button>
      ${onSave ? `<button class="pill-btn" id="ssh-change-overwrite">${t('覆盖保存', 'Overwrite')}</button>` : ''}
    </footer>`;
  const time = mtime && mtime > 0 ? new Date(mtime * 1000).toLocaleString(language === 'zh' ? 'zh-CN' : 'en-GB') : '';
  dialog.querySelector('strong')!.textContent = title;
  dialog.querySelector('small')!.textContent = [host, time].filter(Boolean).join(' · ');
  document.body.append(dialog);
  return new Promise(resolve => {
    const keep = dialog.querySelector<HTMLButtonElement>('#ssh-change-keep')!;
    const reload = dialog.querySelector<HTMLButtonElement>('#ssh-change-reload')!;
    const overwrite = dialog.querySelector<HTMLButtonElement>('#ssh-change-overwrite');
    let confirmingDiscard = false;
    keep.onclick = () => dialog.close('keep');
    const saveAs = dialog.querySelector<HTMLButtonElement>('#change-save-as');
    if (saveAs) saveAs.onclick = () => dialog.close('saveAs');
    if (overwrite) overwrite.onclick = () => dialog.close('overwrite');
    reload.onclick = () => {
      if (dirty && !backup && !confirmingDiscard) {
        confirmingDiscard = true;
        if (overwrite) overwrite.hidden = true;
        dialog.querySelector('#ssh-change-info')!.textContent = t(
          '未保存的修改无法恢复。确定要丢弃这些修改并重新载入吗？',
          'Discard your unsaved changes and reload? You cannot undo this.',
        );
        reload.textContent = t('丢弃并载入', 'Discard and reload');
        keep.focus();
        return;
      }
      dialog.close('reload');
    };
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'saveAs' || dialog.returnValue === 'reload' || dialog.returnValue === 'overwrite' ? dialog.returnValue : 'keep');
    };
    dialog.showModal();
  });
}
