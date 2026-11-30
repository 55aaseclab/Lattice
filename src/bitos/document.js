import { t } from '../../packages/runtime/src/renderer/locale.js';
import { hydrateProjection } from '../business/compiler.mjs';
import { invoke, readArtifact } from './bridge.js';

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function loadProjection(projection, includeNotes = false) {
  const ids = new Set(projection.slideDefinitions.flatMap(slide =>
    Array.from(slide.html.matchAll(/lattice-asset:([a-z0-9][a-z0-9-]*)/g), match => match[1])
  ));
  const urls = new Map();
  for (const assetId of ids) {
    const { blob } = await readArtifact({ assetId });
    urls.set(assetId, await dataUrl(blob));
  }
  return hydrateProjection(projection, { includeNotes, assetUrl: id => urls.get(id) });
}

export function report(error, { hasDraft = false } = {}) {
  const messages = {
    FORBIDDEN: t('Your BitOS permissions do not allow this action.', '当前 BitOS 权限无法执行此操作。'),
    NOT_FOUND: t('This document or artifact is unavailable.', '这份文稿或产物已无法访问。'),
    CONTENT_LOCKED: t('This document is locked.', '这份文稿已锁定。'),
    BITOS_TIMEOUT: t('BitOS did not respond. Try again.', 'BitOS 没有响应，请重试。'),
    REVISION_CONFLICT: (error.currentRevision
      ? t(`Revision ${error.currentRevision} is now current.`, `当前为修订 ${error.currentRevision}。`)
      : t('A newer revision exists.', '已有更新的修订。')) +
      (hasDraft ? t(' Your draft is still here.', '你的草稿仍在。') : ''),
  };
  return messages[error.message] ?? t(`Action failed (${error.message}).`, `操作失败（${error.message}）。`);
}

async function readDeck(revision, includeNotes = false) {
  const input = includeNotes ? { includeNotes } : {};
  try {
    return await invoke('read_deck', revision ? { ...input, revision } : input);
  } catch (error) {
    if (!revision || error.status !== 404) throw error;
    // Some imported documents have a current revision without a history entry.
    const current = await invoke('read_deck', input);
    if (current.body.revision !== revision) throw error;
    return current;
  }
}

export async function readSnapshot(revision, { includeNotes = false } = {}) {
  const result = await readDeck(revision);
  if (!includeNotes || !result.body.projection || !result.actions?.includes('notes')) return result;
  try {
    const withNotes = await readDeck(result.body.revision, true);
    return { body: withNotes.body, actions: withNotes.actions ?? result.actions };
  } catch (error) {
    if (error.status !== 403) throw error;
    return { ...result, actions: result.actions.filter(action => action !== 'notes') };
  }
}

export function canEdit({ body, actions }) {
  return Boolean(body.projection && actions?.includes('update') &&
    !body.document.locked && !body.document.archived && !body.readOnly);
}
