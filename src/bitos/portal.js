import { bootDeckPortal, applyThemeTokens, resolveTheme } from '@55aaseclab/lattice-runtime/renderer';
import { defaultPalette, palettes } from '@55aaseclab/lattice-runtime/themes/simple-light/palettes';
import { deckLocale, t } from '../../packages/runtime/src/renderer/locale.js';
import { installProjectionStyles } from '../business/compiler.mjs';
import { canEdit, loadProjection, readSnapshot, report } from './document.js';
import { invoke } from './bridge.js';
import { createDelivery } from './delivery.js';
import './portal.css';

function documentUrl(fileId, params = {}) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('fileId', fileId);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.href;
}

function legacyDocument(root, source) {
  const article = document.createElement('article');
  article.className = 'bitos-portal-message';
  const heading = document.createElement('h1');
  heading.textContent = source.title;
  const message = document.createElement('p');
  message.textContent = t('This earlier document is read-only.', '旧版文稿为只读。');
  article.append(heading, message);
  for (const slide of source.slides ?? []) {
    const title = document.createElement('h2');
    const body = document.createElement('p');
    title.textContent = slide.title ?? '';
    body.textContent = slide.body ?? '';
    article.append(title, body);
  }
  root.replaceChildren(article);
}

function followPreviews({ baseline, revision, select, open }) {
  let active = true;
  let timer;
  let lastJobId;
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    active = false;
    clearTimeout(timer);
  });

  async function check() {
    try {
      if (document.hidden) return;
      const { body } = await invoke('get_preview_reference');
      const next = body.preview;
      if (!active || !next || next.jobId === lastJobId) return;
      lastJobId = next.jobId;
      if (body.revision === revision) select(next.slideId);
      else open(next.slideId);
    } catch {
      // The document remains usable while the preview service is unavailable.
    } finally {
      if (active) timer = setTimeout(check, 4000);
    }
  }

  baseline.then(({ body }) => {
    lastJobId = body.preview?.jobId;
    if (active) timer = setTimeout(check, 4000);
  });
}

export async function openBitOSPortal(root) {
  document.documentElement.lang = deckLocale();
  const status = document.createElement('p');
  status.className = 'bitos-portal-message';
  status.setAttribute('role', 'status');
  status.textContent = t('Loading document…', '正在读取文稿…');
  root.replaceChildren(status);
  const params = new URLSearchParams(location.search);
  const fileId = params.get('fileId');
  if (!fileId || window.parent === window) {
    status.textContent = t('Open a Lattice document from BitOS.', '请从 BitOS 打开 Lattice 文稿。');
    return;
  }

  const presenting = params.get('present') === '1';
  const presenter = presenting && params.get('presenter') === '1';
  const editing = !presenting && params.get('edit') === '1';
  const slideId = params.get('slide');
  const previewUrl = (id = slideId) => documentUrl(fileId, { slide: id });
  const watchPreviews = !editing && !presenting && !params.has('revision');
  const baseline = watchPreviews ? invoke('get_preview_reference').catch(() => ({ body: {} })) : null;

  try {
    const result = await readSnapshot(editing ? undefined : params.get('revision'), { includeNotes: !presenting || presenter });
    const { projection, revision } = result.body;
    if (!projection) {
      legacyDocument(root, result.body.document);
      return;
    }
    const actions = result.actions ?? ['read'];
    const deck = await loadProjection(projection, actions.includes('notes'));
    installProjectionStyles(projection);

    if (editing && canEdit(result)) {
      const { openEditor } = await import('./editor.js');
      await openEditor(root, result, deck, previewUrl, slideId);
      return;
    }

    const currentSlide = () => deck.slideDefinitions[window.__latticeReveal?.getIndices().h ?? 0]?.id;
    const present = (withNotes = false) => location.assign(documentUrl(fileId, {
      present: '1', presenter: withNotes ? '1' : null, revision, slide: currentSlide(),
    }));
    const canExport = actions.includes('export') && !result.body.document.archived;
    const canPreview = actions.includes('render') && !result.body.document.archived;
    const mount = presenting ? document.createElement('div') : root;
    const delivery = createDelivery(root, revision, previewUrl());
    let v2Decks;
    if (presenting) {
      const [{ createV2DeckDescriptor }] = await Promise.all([
        import('@55aaseclab/lattice-runtime/presentation'),
        import('@55aaseclab/lattice-runtime/renderer/presentation.css'),
      ]);
      applyThemeTokens(resolveTheme(palettes, deck.paletteId, defaultPalette));
      root.dataset.latticeDeck = deck.id;
      v2Decks = { [deck.id]: createV2DeckDescriptor({
        manifest: deck.manifest,
        slides: deck.slideDefinitions,
        notes: Object.fromEntries(deck.slideDefinitions.map(slide => [slide.id, slide.notes])),
      }) };
      const back = document.createElement('a');
      back.className = 'app-menu-link bitos-presentation-back';
      back.href = previewUrl();
      back.textContent = t('Back to preview', '返回预览');
      root.replaceChildren(mount, back);
    }

    bootDeckPortal({
      container: mount,
      deckRegistry: { [deck.id]: deck },
      themes: palettes,
      defaultTheme: deck.paletteId ?? defaultPalette,
      enablePdf: canExport,
      enablePptx: canExport,
      v2Decks,
      embedded: {
        deckId: deck.id,
        slideId,
        editHref: canEdit(result) ? documentUrl(fileId, { edit: '1', slide: currentSlide() }) : null,
        present,
        presenter: actions.includes('notes') ? () => present(true) : null,
        preview: canPreview ? () => delivery('preview', currentSlide()) : null,
        export: delivery,
      },
    });
    if (baseline && canPreview) {
      followPreviews({
        baseline,
        revision,
        select: id => {
          const index = deck.slideDefinitions.findIndex(slide => slide.id === id);
          if (index >= 0) window.__latticeReveal?.slide(index);
        },
        open: id => location.replace(documentUrl(fileId, { slide: id })),
      });
    }
  } catch (error) {
    status.textContent = report(error);
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = t('Retry', '重试');
    retry.onclick = () => openBitOSPortal(root);
    root.replaceChildren(status, retry);
  }
}
