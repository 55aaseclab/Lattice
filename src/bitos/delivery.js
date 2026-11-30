import { t } from '../../packages/runtime/src/renderer/locale.js';
import { invoke, newKey, readArtifact } from './bridge.js';
import { report } from './document.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createDelivery(root, revision, latestUrl) {
  let active = false;
  let pending;
  const status = document.createElement('p');
  status.className = 'bitos-render-status';
  status.setAttribute('role', 'status');
  status.hidden = true;

  return async (format, slideId) => {
    if (active) return;
    const preview = format === 'preview';
    const selection = preview && slideId ? [slideId] : undefined;
    const key = `${format}:${slideId ?? ''}`;
    if (pending?.key !== key) pending = {
      key,
      args: { expectedRevision: revision, idempotencyKey: newKey(), ...(preview ? { slideIds: selection } : { format }) },
    };
    active = true;
    if (!status.isConnected) root.append(status);
    status.hidden = false;
    status.textContent = t('Rendering…', '正在渲染…');
    try {
      let job = pending.job ?? (await invoke(preview ? 'preview' : 'export', pending.args)).body;
      pending.job = job;
      const deadline = Date.now() + 120000;
      while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
        await wait(500);
        job = (await invoke('get_job', { jobId: job.jobId })).body;
        pending.job = job;
      }
      if (['queued', 'running'].includes(job.status)) throw new Error('BITOS_TIMEOUT');
      if (job.status !== 'succeeded') {
        pending = undefined;
        throw new Error(job.error?.code || 'RENDER_FAILED');
      }
      const { blob, fileName } = await readArtifact({ artifactId: job.artifacts[0].artifactId });
      const url = URL.createObjectURL(blob);
      if (preview) {
        const dialog = document.createElement('dialog');
        dialog.className = 'bitos-preview';
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = t('Close preview', '关闭预览');
        close.onclick = () => dialog.close();
        const image = document.createElement('img');
        image.alt = t('Rendered slide preview', '渲染后的幻灯片预览');
        image.src = url;
        dialog.append(close, image);
        dialog.addEventListener('close', () => {
          URL.revokeObjectURL(url);
          dialog.remove();
        }, { once: true });
        root.append(dialog);
        dialog.showModal();
      } else {
        const download = document.createElement('a');
        download.href = url;
        download.download = fileName;
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      status.textContent = t(`Rendered revision ${job.revision}`, `已渲染修订 ${job.revision}`);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) pending = undefined;
      status.textContent = report(error);
      if (error.message === 'REVISION_CONFLICT') {
        const link = document.createElement('a');
        link.href = latestUrl;
        link.textContent = t('Open latest revision', '打开最新修订');
        status.append(' ', link);
      }
    } finally {
      active = false;
    }
  };
}
