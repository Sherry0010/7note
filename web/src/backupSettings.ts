import type { BackupSettings } from './versions';
import type { AppLanguage } from './types';
import { bindSettingsControls, settingsControl } from './settingsControls';

export function renderBackupSettings(
  language: AppLanguage, settings: BackupSettings, update: (settings: BackupSettings) => void,
): void {
  const pane = document.getElementById('backup-settings')!;
  const t = (zh: string, en: string) => language === 'en' ? en : zh;
  const row = (key: keyof BackupSettings, title: string, description = '', unit = '', max = 0) =>
    settingsControl('backup-' + key, title, description, unit, max);
  pane.innerHTML = `
    <div class="setting-card">
      ${row('auto', t('自动备份', 'Automatic backups'), t('每篇有修改的文档独立计时。备份不会写回原文件。', 'Each changed note has its own timer. Backups leave the original file unchanged.'))}
      ${row('minutes', t('备份间隔', 'Interval'), '', t('分钟', 'min'), 1440)}
    </div>
    <div class="setting-card">
      ${row('initial', t('首次编辑前保留原文', 'Keep the original before editing'))}
      ${row('onSave', t('手动保存时备份', 'Back up on manual save'))}
      ${row('onClose', t('关闭文档或退出时备份', 'Back up on close and quit'), t('即使关闭时选择不保存，也会保留已修改的版本。', 'Includes changes discarded when closing a tab.'))}
      ${row('drafts', t('自动备份临时草稿', 'Include drafts'))}
    </div>
    <div class="setting-card">
      ${row('remote', t('允许备份 SSH 文档', 'Allow SSH backups'), t('远程版本仅保存在文档所在的服务器。断线时，未上传的修改只保留在内存中。', 'Remote versions stay on the document’s server. Offline edits remain in memory until uploaded.'))}
      <label class="setting-row setting-row-stack">
        <span class="setting-row-label">${t('服务器备份目录', 'Server backup folder')}</span>
        <input id="backup-backupPath" class="path-box" type="text" spellcheck="false" autocomplete="off" required>
        <span class="setting-row-desc">${t('更改目录不会移动已有版本。切回原目录即可查看。', 'Changing folders leaves existing versions in place. Switch back to view them.')}</span>
      </label>
    </div>
    <div class="setting-block">
      <div class="setting-block-title">${t('保留规则', 'Retention')}</div>
      <div class="setting-card">
        ${row('days', t('自动版本保留时间', 'Keep automatic versions'), '', t('天', 'days'), 3650)}
        ${row('count', t('每篇文档最多保留', 'Automatic versions per note'), '', t('个自动版本', 'versions'), 10000)}
        ${row('mb', t('快照空间上限', 'Snapshot storage limit'), '', 'MB', 1000000)}
      </div>
      <div class="setting-row-desc">${t(
        '仅备份 Markdown 文字和图片链接，内嵌图片会替换为占位符。手动版本长期保留，恢复记录至少保留 30 天。达到上限时优先清理较早的自动版本。',
        'Text and image links only. Embedded images become placeholders. Manual versions are kept indefinitely and restore points for at least 30 days. Old automatic versions expire first.',
      )}</div>
    </div>`;
  bindSettingsControls('backup-', settings, update, settings.auto ? [] : ['minutes', 'initial', 'onSave', 'onClose', 'drafts']);
  const path = pane.querySelector<HTMLInputElement>('#backup-backupPath')!;
  path.value = settings.backupPath;
  path.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) path.blur(); };
  path.onchange = () => {
    const backupPath = path.value.trim().replace(/\/+$/, '');
    if (!/^~?\/[^/]/.test(backupPath) || /[\x00-\x1f\x7f]/.test(backupPath) ||
        backupPath.split('/').some(part => part === '.' || part === '..')) {
      path.setCustomValidity(t('请输入以 ~/ 或 / 开头的服务器目录，不能包含 . 或 .. 路径段。', 'Enter a folder starting with ~/ or / without . or .. segments.'));
      path.reportValidity();
      path.setCustomValidity('');
      path.value = settings.backupPath;
      return;
    }
    update({ ...settings, backupPath });
  };
}
