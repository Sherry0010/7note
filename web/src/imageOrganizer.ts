import { nativeBridge } from './bridge';
import { isWebImage, type ImageReference, type OrganizeOptions } from './imageReferences';
import type { AppLanguage } from './types';

export function chooseImageOrganization(filePath: string, source: string | undefined, images: ImageReference[],
                                        language: AppLanguage): Promise<OrganizeOptions | undefined> {
  const t = (zh: string, en: string) => language === 'zh' ? zh : en;
  const parent = filePath.slice(0, filePath.lastIndexOf('/')) || '/';
  const options: OrganizeOptions = {
    directory: filePath.replace(/\.[^./]+$/, '') + '.assets', sourceDirectory: source || parent, move: false, preview: {},
  };
  const dialog = document.createElement('dialog');
  dialog.id = 'image-organizer';
  dialog.setAttribute('aria-labelledby', 'organize-heading');
  dialog.innerHTML = `
    <h2 id="organize-heading">${t('整理图片目录', 'Organize Images')}</h2>
    <p>${t('整理后会保存当前文档，仅更新图片引用。网络图片保持原样。', 'Save this note with updated image links. Web images stay unchanged.')}</p>
    <label>${t('目标目录', 'Destination')}<button class="pill-btn" id="images-target"></button></label>
    <label>${t('相对路径的来源目录', 'Resolve relative paths from')}<button class="pill-btn" id="images-source"></button></label>
    <div id="images-count" role="status"></div>
    <details hidden><summary></summary><pre></pre></details>
    <fieldset>
      <label><input type="radio" name="operation" value="copy" checked> ${t('复制', 'Copy')}</label>
      <label><input type="radio" name="operation" value="move"> ${t('剪切', 'Move')}</label>
    </fieldset>
    <pre id="images-move-paths" hidden></pre>
    <label id="images-risk" hidden><input type="checkbox"> ${t('确认移除上面列出的原图。其他文档和历史版本中的共享引用可能失效。', 'Remove the originals listed above. Links in other notes and older versions may break.')}</label>
    <footer>
      <button class="pill-btn" id="images-cancel" autofocus>${t('取消', 'Cancel')}</button>
      <button class="pill-btn primary" id="images-apply" disabled>${t('整理并保存', 'Organize and Save')}</button>
    </footer>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const run = get<HTMLButtonElement>('#images-apply');
  const risk = get('#images-risk');
  const paths = get('#images-move-paths');
  const consent = get<HTMLInputElement>('#images-risk input');
  const status = get('#images-count');
  let ready = false;
  let revision = 0;
  function update() {
    options.move = get<HTMLInputElement>('[value=move]').checked;
    risk.hidden = paths.hidden = !options.move || !paths.textContent;
    run.disabled = !ready || (!risk.hidden && !consent.checked);
  }
  async function preview() {
    const id = ++revision;
    ready = consent.checked = false;
    paths.textContent = '';
    update();
    get('#images-source').textContent = options.sourceDirectory!;
    get('#images-target').textContent = options.directory;
    get('details').hidden = true;
    status.textContent = t('正在检查图片…', 'Checking images…');
    try {
      const info = await nativeBridge.inspectImages(filePath, images, options.directory, options.sourceDirectory);
      if (revision !== id || !dialog.open) return;
      if (!info || info.error) throw Error(info?.error || t('无法检查目录', 'Cannot inspect folders'));
      const { local, embedded, already, missing } = info;
      options.preview = info.preview;
      paths.textContent = info.movePaths.join('\n');
      const web = images.filter(i => isWebImage(i.src)).length;
      status.textContent = t(`本地 ${local}（已在目标目录 ${already}） · 内嵌 ${embedded} · 网络 ${web}`,
        `Local ${local} (${already} in destination) · Embedded ${embedded} · Web ${web}`);
      if (missing.length) {
        get('details').hidden = false;
        get('summary').textContent = t(`找不到 ${missing.length} 张图片，保留原引用`, `${missing.length} missing images will keep their links`);
        get('pre').textContent = missing.join('\n');
      }
      ready = local + embedded > 0;
      update();
    } catch (e) {
      if (revision === id) status.textContent = String(e);
    }
  }
  for (const [selector, key] of [['#images-source', 'sourceDirectory'], ['#images-target', 'directory']] as const) {
    get(selector).onclick = async () => {
      const picked = await nativeBridge.chooseImageDirectory(options[key]!);
      if (!dialog.open || !picked?.path) return;
      if (key === 'sourceDirectory') {
        // A manual choice overrides all per-link hints from Save As for this operation.
        for (const image of images) delete image.sourceDirectory;
      }
      options[key] = picked.path;
      await preview();
    };
  }
  dialog.onchange = update;
  get('#images-cancel').onclick = () => dialog.close();
  run.onclick = () => { if (!run.disabled) dialog.close('apply'); };
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'apply' ? options : undefined);
    };
    document.body.append(dialog);
    dialog.showModal();
    void preview();
  });
}
