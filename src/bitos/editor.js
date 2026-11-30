import '@55aaseclab/lattice-runtime/themes/simple-light/styles.css';
import '@55aaseclab/lattice-runtime/themes/simple-light/presets.css';
import '@55aaseclab/lattice-runtime/renderer/presentation.css';
import { defaultPalette, palettes } from '@55aaseclab/lattice-runtime/themes/simple-light/palettes';
import { applyThemeTokens, resolveTheme } from '../../packages/runtime/src/renderer/theme.js';
import { createSlideRuntime } from '@55aaseclab/lattice-runtime/slide-runtime';
import { createV2DeckDescriptor } from '@55aaseclab/lattice-runtime/presentation';
import { renderPresentationApp } from '@55aaseclab/lattice-runtime/renderer/presentation-app';
import { hydrateProjection, installProjectionStyles } from '../business/compiler.mjs';
import { invoke, newKey, readArtifact } from './bridge.js';
import './editor.css';

const zh = navigator.language.startsWith('zh');
const t = (en, cn) => zh ? cn : en;
document.documentElement.lang = zh ? 'zh-CN' : 'en';
const root = document.querySelector('#app');
const params = new URLSearchParams(location.search);
const launchPresentation = params.get('present') === '1';
const launchRevision = launchPresentation ? params.get('revision') : null;
const textFields = {
  title: t('Title', '标题'), subtitle: t('Subtitle', '副标题'), body: t('Body', '正文'),
  left: t('Left column', '左栏'), right: t('Right column', '右栏'), footnote: t('Footnote', '脚注'),
};
const layoutNames = {
  'title-body': t('Title and body', '标题和正文'),
  'title-slide': t('Title slide', '标题页'),
  'section-header': t('Section header', '章节页'),
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, handle, className) {
  const node = element('button', className, text);
  node.type = 'button';
  node.onclick = handle;
  return node;
}

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function loadProjection(projection) {
  const ids = new Set(projection.slideDefinitions.flatMap(slide =>
    Array.from(slide.html.matchAll(/lattice-asset:([a-z0-9][a-z0-9-]*)/g), match => match[1])
  ));
  const urls = new Map();
  for (const assetId of ids) {
    const { blob } = await readArtifact({ assetId });
    urls.set(assetId, await dataUrl(blob));
  }
  return hydrateProjection(projection, { assetUrl: id => urls.get(id) });
}

function report(error) {
  const messages = {
    FORBIDDEN: t('Your BitOS permissions do not allow this action.', '当前 BitOS 权限无法执行此操作。'),
    NOT_FOUND: t('This document or artifact is unavailable.', '这份文稿或产物已无法访问。'),
    CONTENT_LOCKED: t('This document is locked.', '这份文稿已锁定。'),
    BITOS_TIMEOUT: t('BitOS did not respond. Try again.', 'BitOS 没有响应，请重试。'),
    REVISION_CONFLICT: error.currentRevision
      ? t(`Revision ${error.currentRevision} is now current. Your draft is still here.`, `当前为修订 ${error.currentRevision}。你的草稿仍在。`)
      : t('A newer revision exists. Your draft is still here.', '已有更新的修订。你的草稿仍在。'),
  };
  return messages[error.message] ?? t(`Action failed (${error.message}).`, `操作失败（${error.message}）。`);
}

async function readDeck(revision, includeNotes = false) {
  return invoke('read_deck', { ...(revision ? { revision } : {}), ...(includeNotes ? { includeNotes } : {}) });
}

function applyPalette(deck) {
  applyThemeTokens(resolveTheme(palettes, deck.paletteId, defaultPalette), { root });
  root.dataset.latticeDeck = deck.id;
}

async function present(target, deck, slideId) {
  const descriptor = createV2DeckDescriptor({ manifest: deck.manifest, slides: deck.slideDefinitions });
  const url = new URL(location.href);
  if (slideId) url.searchParams.set('slide', slideId);
  // Keep navigation inside the sandbox. The BitOS document URL belongs to the parent.
  const history = { replaceState() {}, pushState() {} };
  const result = await renderPresentationApp(target, descriptor, { history, location: url, exposeHook: false });
  return result.hook;
}

function textLeaves(value, path, result = []) {
  if (path.length > 10) return result;
  if (typeof value === 'string') {
    const last = path.at(-1);
    if (!['kind', 'id', 'assetId', 'stop', 'layout', 'tone'].includes(last) &&
        !String(last).endsWith('Stop') && path[0] !== 'stops') result.push([path, value]);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) textLeaves(child, [...path, Array.isArray(value) ? Number(key) : key], result);
  }
  return result;
}

function editor(initial, initialDeck, initialActions, initialGuidance) {
  let { document: source, revision } = initial;
  let deck = initialDeck;
  let actions = initialActions;
  let guidance = initialGuidance;
  let draft = structuredClone(source);
  let slideId = draft.content.slides[0].id;
  let runtime;
  let presentation;
  let busy = false;
  let conflict = false;
  let saveRequest;
  let jobRequest;
  const changes = new Map();

  const shell = element('main', 'editor');
  const header = element('header', 'editor-header');
  const identity = element('div', 'editor-identity');
  const title = element('h1');
  const revisionLabel = element('span', 'editor-revision');
  identity.append(title, revisionLabel);
  const toolbar = element('div', 'editor-toolbar');
  const saveButton = button(t('Save', '保存'), save, 'editor-primary');
  const presentButton = button(t('Present', '放映'), showPresentation);
  const previewButton = button(t('Preview PNG', '预览 PNG'), () => deliver('preview'));
  const pdfButton = button('PDF', () => deliver('pdf'));
  const pptxButton = button('PPTX', () => deliver('pptx'));
  toolbar.append(presentButton, previewButton, pdfButton, pptxButton, saveButton);
  header.append(identity, toolbar);

  const body = element('div', 'editor-body');
  const sidebar = element('nav', 'editor-sequence');
  sidebar.setAttribute('aria-label', t('Slide order', '页序'));
  const sidebarHeader = element('div', 'editor-section-heading');
  sidebarHeader.append(element('h2', '', t('Slides', '幻灯片')));
  const addButton = button(t('+ Slide', '+ 插页'), insertSlide);
  sidebarHeader.append(addButton);
  const list = element('ol', 'editor-slide-list');
  const ordering = element('div', 'editor-ordering');
  const up = button(t('Move up', '上移'), () => move(-1));
  const down = button(t('Move down', '下移'), () => move(1));
  ordering.append(up, down);
  sidebar.append(sidebarHeader, list, ordering);

  const stage = element('section', 'editor-stage');
  const canvasWell = element('div', 'editor-canvas-well');
  const sheet = element('div', 'editor-sheet');
  const canvas = element('div', 'editor-canvas');
  sheet.append(canvas);
  canvasWell.append(sheet);
  const nav = element('div', 'editor-page-nav');
  const previous = button(t('← Previous', '← 上一页'), () => step(-1));
  const next = button(t('Next →', '下一页 →'), () => step(1));
  const position = element('span');
  nav.append(previous, position, next);
  stage.append(canvasWell, nav);
  const inspector = element('aside', 'editor-inspector');
  const inspectorHeading = element('div', 'editor-section-heading');
  inspectorHeading.append(element('h2', '', t('Slide content', '页面内容')));
  const fields = element('fieldset', 'editor-fields');
  inspector.append(inspectorHeading, fields);
  body.append(sidebar, stage, inspector);
  const statusBar = element('footer', 'editor-footer');
  const status = element('span');
  status.setAttribute('role', 'status');
  const reload = button(t('Discard draft and load latest', '放弃草稿并读取新版'), discard);
  const previewOutput = element('dialog', 'editor-preview');
  const closePreview = button(t('Close preview', '关闭预览'), () => previewOutput.close());
  const previewImage = element('img');
  previewImage.alt = t('Rendered slide preview', '渲染后的幻灯片预览');
  previewOutput.append(closePreview, previewImage);
  statusBar.append(status, reload);
  shell.append(header, body, statusBar, previewOutput);
  const presentationLayer = element('section', 'editor-presentation');
  presentationLayer.hidden = true;
  const presentationMount = element('div', 'editor-presentation-mount');
  const back = button(t('Back to editor', '返回编辑'), hidePresentation, 'editor-back');
  const presentationRevision = element('span', 'editor-presentation-revision');
  presentationLayer.append(presentationMount, back, presentationRevision);
  root.replaceChildren(shell, presentationLayer);

  const slide = () => draft.content.slides.find(item => item.id === slideId);
  const slideIndex = () => draft.content.slides.findIndex(item => item.id === slideId);
  const canUpdate = () => actions.includes('update') && !source.locked && !source.archived;
  const dirty = () => draft.title !== source.title || changes.size > 0 ||
    draft.content.slides.some((item, index) => item.id !== source.content.slides[index]?.id);

  function setStatus(text, problem = false) {
    status.textContent = text;
    status.dataset.problem = String(problem);
  }

  function refreshControls() {
    const modified = dirty();
    const canChange = canUpdate() && !busy && !conflict && !saveRequest;
    title.textContent = draft.title || source.title;
    revisionLabel.textContent = t(`Revision ${revision}`, `修订 ${revision}`);
    saveButton.hidden = addButton.hidden = ordering.hidden = !canUpdate();
    saveButton.disabled = busy || conflict || !modified && !saveRequest;
    presentButton.disabled = busy || modified || Boolean(saveRequest);
    previewButton.hidden = !actions.includes('render') || source.archived;
    pdfButton.hidden = pptxButton.hidden = !actions.includes('export') || source.archived;
    previewButton.disabled = pdfButton.disabled = pptxButton.disabled = presentButton.disabled;
    fields.disabled = !canChange;
    addButton.disabled = !canChange || draft.content.slides.length >= 100;
    up.disabled = !canChange || slideIndex() === 0;
    down.disabled = !canChange || slideIndex() === draft.content.slides.length - 1;
    previous.disabled = slideIndex() === 0;
    next.disabled = slideIndex() === draft.content.slides.length - 1;
    reload.hidden = !conflict;
    reload.textContent = modified ? t('Discard draft and load latest', '放弃草稿并读取新版') : t('Load latest revision', '读取最新修订');
    reload.disabled = busy;
    position.textContent = `${slideIndex() + 1} / ${draft.content.slides.length}`;
  }

  function drawOrder() {
    list.replaceChildren(...draft.content.slides.map((item, index) => {
      const row = element('li');
      const name = item.title || layoutNames[item.layout] || item.layout;
      const select = button('', () => selectSlide(item.id), 'editor-slide');
      select.append(element('span', 'editor-slide-number', String(index + 1)), element('span', 'editor-slide-title', name));
      select.setAttribute('aria-current', item.id === slideId ? 'true' : 'false');
      row.append(select);
      return row;
    }));
  }

  function updateOrderTitle() {
    const item = slide();
    list.children[slideIndex()]?.querySelector('.editor-slide-title')?.replaceChildren(item.title || layoutNames[item.layout] || item.layout);
  }

  function field(label, value, onInput, multiline = false) {
    const wrapper = element('label', 'editor-field');
    wrapper.append(element('span', '', label));
    const input = element(multiline ? 'textarea' : 'input');
    input.maxLength = 20000;
    if (multiline) input.rows = 4;
    input.value = value ?? '';
    input.oninput = () => {
      onInput(input.value);
      refreshControls();
      setStatus(dirty() ? t('Unsaved changes', '有未保存的改动') : t('All changes saved', '已保存所有改动'));
    };
    wrapper.append(input);
    fields.append(wrapper);
    return input;
  }

  function remember(key, current, original, operation) {
    if (current === original || current === '' && original === undefined) changes.delete(key);
    else changes.set(key, operation);
  }

  function drawInspector() {
    const item = slide();
    const original = source.content.slides.find(value => value.id === item.id);
    fields.replaceChildren();
    field(t('Document title', '文稿标题'), draft.title, value => { draft.title = value; }).maxLength = 200;
    const type = layoutNames[item.layout] || item.layout;
    fields.append(element('p', 'editor-layout', type));
    const nativeFields = guidance?.layouts?.[item.layout]?.fields ?? Object.keys(item);
    for (const key of nativeFields) {
      if (Object.hasOwn(textFields, key) && !item[`${key}Nodes`]) {
        const control = field(textFields[key], item[key], value => updateField([key], value), ['body', 'left', 'right'].includes(key));
        if (key === 'title') control.dataset.slideTitle = '';
      } else if (item[key] && typeof item[key] === 'object') {
        for (const [path, value] of textLeaves(item[key], [key])) {
          field(path.map(part => typeof part === 'number' ? part + 1 : part).join(' · '), value, nextValue => updateField(path, nextValue), true);
        }
      }
    }
    if (actions.includes('notes')) {
      field(t('Speaker notes', '演讲者备注'), draft.notes?.[slideId], value => {
        draft.notes ??= {};
        draft.notes[slideId] = value;
        remember(`${slideId}:notes`, value, source.notes?.[slideId], { kind: 'set_notes', slideId, notes: value });
      }, true);
    }

    function updateField(path, value) {
      const parent = path.slice(0, -1).reduce((target, key) => target[key], item);
      parent[path.at(-1)] = value;
      if (original) {
        const old = path.reduce((target, key) => target?.[key], original);
        remember(`${item.id}:${JSON.stringify(path)}`, value, old, {
          kind: 'set_content_field', slideId: item.id, fieldPath: path, value,
        });
      }
      if (path.length === 1 && path[0] === 'title') {
        updateOrderTitle();
        const heading = canvas.querySelector('.title h1, .title h2, .editor-draft-title');
        if (heading) heading.textContent = value;
      }
    }
  }

  function fitCanvas() {
    const { width, height } = deck.canvas;
    const scale = Math.min(canvasWell.clientWidth / width, canvasWell.clientHeight / height, 1.5);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.style.transform = `scale(${scale})`;
    sheet.style.width = `${width * scale}px`;
    sheet.style.height = `${height * scale}px`;
  }
  new ResizeObserver(fitCanvas).observe(canvasWell);

  async function drawCanvas() {
    runtime?.destroy();
    runtime = undefined;
    canvas.replaceChildren();
    fitCanvas();
    const definition = deck.slideDefinitions.find(item => item.id === slideId);
    if (!definition) {
      const placeholder = element('div', 'editor-draft-card');
      canvas.append(placeholder);
      placeholder.append(element('h2', 'editor-draft-title', slide().title));
      placeholder.append(element('p', '', t('Save to render this new slide.', '保存后渲染这张新幻灯片。')));
      return;
    }
    const current = createSlideRuntime({ slide: definition, container: canvas });
    runtime = current;
    try {
      await current.ready();
      if (runtime !== current) return;
      await current.seek(definition.durationFrames - 1);
      if (runtime !== current) return;
      const heading = canvas.querySelector('.title h1, .title h2');
      if (heading && changes.has(`${slideId}:["title"]`)) heading.textContent = slide().title;
    } catch (error) {
      if (runtime === current) setStatus(report(error), true);
    }
  }

  canvas.ondblclick = event => {
    if (event.target.closest('.title, .editor-draft-title')) fields.querySelector('[data-slide-title]')?.focus();
  };

  function selectSlide(id) {
    if (!draft.content.slides.some(item => item.id === id)) return;
    slideId = id;
    drawOrder();
    drawInspector();
    refreshControls();
    void drawCanvas();
  }

  function step(delta) {
    const item = draft.content.slides[slideIndex() + delta];
    if (item) selectSlide(item.id);
  }

  function move(delta) {
    const slides = draft.content.slides;
    const index = slideIndex();
    const other = index + delta;
    if (other < 0 || other >= slides.length) return;
    [slides[index], slides[other]] = [slides[other], slides[index]];
    drawOrder();
    refreshControls();
    setStatus(t('Unsaved changes', '有未保存的改动'));
  }

  function insertSlide() {
    const item = { id: `slide-${newKey()}`, layout: 'title-body', title: t('New slide', '新幻灯片'), body: '' };
    draft.content.slides.splice(slideIndex() + 1, 0, item);
    selectSlide(item.id);
    setStatus(t('Unsaved changes', '有未保存的改动'));
    fields.querySelector('[data-slide-title]')?.select();
  }

  function replaceSnapshot(result, loaded) {
    const previousId = slideId;
    deck = loaded;
    source = result.body.document;
    revision = result.body.revision;
    actions = result.actions ?? actions;
    draft = structuredClone(source);
    changes.clear();
    conflict = false;
    saveRequest = undefined;
    jobRequest = undefined;
    installProjectionStyles(result.body.projection);
    applyPalette(deck);
    selectSlide(draft.content.slides.some(item => item.id === previousId) ? previousId : draft.content.slides[0].id);
  }

  async function save() {
    if (busy || conflict || !canUpdate()) return;
    if (!saveRequest) {
      if (draft.title !== source.title && !draft.title.trim()) {
        setStatus(t('Enter a document title.', '请输入文稿标题。'), true);
        return;
      }
      const operations = [];
      if (draft.title !== source.title) operations.push({ kind: 'set_metadata', patch: { title: draft.title } });
      const originalIds = source.content.slides.map(item => item.id);
      const inserted = draft.content.slides.filter(item => !originalIds.includes(item.id));
      for (const item of inserted) operations.push({ kind: 'add_slide', slide: structuredClone(item) });
      operations.push(...changes.values());
      const ids = draft.content.slides.map(item => item.id);
      const addedOrder = [...originalIds, ...inserted.map(item => item.id)];
      if (ids.some((id, index) => id !== addedOrder[index])) operations.push({ kind: 'reorder_slides', slideIds: ids });
      if (!operations.length) return;
      if (operations.length > 50) {
        setStatus(t('A save accepts up to 50 changes. Undo some edits to save this batch.', '一次最多保存 50 项改动，请撤回一些改动后再保存。'), true);
        return;
      }
      saveRequest = { expectedRevision: revision, idempotencyKey: newKey(), operations };
    }
    busy = true;
    refreshControls();
    setStatus(t('Saving…', '正在保存…'));
    let committed = false;
    try {
      const { body: saved } = await invoke('apply_edits', saveRequest);
      committed = true;
      const result = await readDeck(saved.revision, actions.includes('notes'));
      replaceSnapshot(result, await loadProjection(result.body.projection));
      setStatus(t(`Saved revision ${revision}`, `已保存修订 ${revision}`));
    } catch (error) {
      conflict = !committed && error.message === 'REVISION_CONFLICT';
      if (!committed && error.status >= 400 && error.status < 500) saveRequest = undefined;
      setStatus(committed ? t('Revision saved. Press Save to reload the saved revision.', '修订已保存。点击保存重新读取。') : report(error), true);
    } finally {
      busy = false;
      refreshControls();
    }
  }

  async function discard() {
    busy = true;
    refreshControls();
    try {
      const { result, loaded, layouts } = await loadSnapshot();
      guidance = layouts;
      replaceSnapshot(result, loaded);
      setStatus(t(`Opened revision ${revision}`, `已打开修订 ${revision}`));
    } catch (error) {
      setStatus(report(error), true);
    } finally {
      busy = false;
      refreshControls();
    }
  }

  async function showPresentation() {
    if (busy || dirty()) return;
    busy = true;
    refreshControls();
    try {
      const { body: snapshot } = await readDeck(revision);
      const pinned = await loadProjection(snapshot.projection);
      shell.hidden = true;
      presentationLayer.hidden = false;
      presentationRevision.textContent = revisionLabel.textContent;
      back.disabled = true;
      presentation = await present(presentationMount, pinned, slideId);
      if (!presentation) throw new Error('PRESENTATION_UNAVAILABLE');
    } catch (error) {
      hidePresentation();
      setStatus(report(error), true);
    } finally {
      busy = false;
      back.disabled = false;
      refreshControls();
    }
  }

  function hidePresentation() {
    presentation?.destroy();
    presentation = undefined;
    presentationMount.replaceChildren();
    presentationLayer.hidden = true;
    shell.hidden = false;
    presentButton.focus();
  }

  async function deliver(format) {
    if (busy || dirty()) return;
    const preview = format === 'preview';
    const jobKey = `${revision}:${format}:${preview ? slideId : ''}`;
    if (!jobRequest || jobRequest.key !== jobKey) jobRequest = {
      key: jobKey,
      args: { expectedRevision: revision, idempotencyKey: newKey(), ...(preview ? { slideIds: [slideId] } : { format }) },
    };
    busy = true;
    refreshControls();
    setStatus(t('Rendering…', '正在渲染…'));
    try {
      const kind = preview ? 'preview' : 'export';
      const request = jobRequest;
      let job = request.job ?? (await invoke(kind, request.args)).body;
      request.job = job;
      const deadline = Date.now() + 120000;
      while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
        await wait(500);
        job = (await invoke('get_job', { jobId: job.jobId })).body;
        request.job = job;
      }
      if (['queued', 'running'].includes(job.status)) throw new Error('BITOS_TIMEOUT');
      if (job.status !== 'succeeded') {
        jobRequest = undefined;
        throw new Error(job.error?.code || 'RENDER_FAILED');
      }
      const { blob, fileName } = await readArtifact({ artifactId: job.artifacts[0].artifactId });
      const url = URL.createObjectURL(blob);
      if (preview) {
        previewImage.src = url;
        previewOutput.showModal();
        previewOutput.addEventListener('close', () => URL.revokeObjectURL(url), { once: true });
      } else {
        const download = element('a');
        download.href = url;
        download.download = fileName;
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      setStatus(t(`Rendered revision ${job.revision}`, `已渲染修订 ${job.revision}`));
    } catch (error) {
      if (error.message === 'REVISION_CONFLICT') {
        conflict = true;
        jobRequest = undefined;
      }
      setStatus(report(error), true);
    } finally {
      busy = false;
      refreshControls();
    }
  }

  selectSlide(slideId);
  setStatus(source.locked ? t('Content locked', '内容已锁定') : canUpdate() ? t('All changes saved', '已保存所有改动') : t('Read-only access', '只读权限'));
}

async function loadSnapshot() {
  let result = await readDeck(launchRevision);
  const actions = result.actions ?? ['read'];
  if (!result.body.projection) return { result };
  if (!launchPresentation && actions.includes('notes')) {
    try {
      const withNotes = await readDeck(result.body.revision, true);
      result = { body: withNotes.body, actions: withNotes.actions ?? actions };
    } catch (error) {
      if (error.status !== 403) throw error;
      result.actions = actions.filter(action => action !== 'notes');
    }
  }
  const loaded = await loadProjection(result.body.projection);
  let layouts;
  if (!launchPresentation && actions.includes('update') && !result.body.document.locked) {
    const { body } = await invoke('get_slot_guidance');
    if (body.revision === result.body.revision) layouts = body;
  }
  return { result, loaded, layouts };
}

async function open() {
  const message = element('p', 'editor-message', t('Loading document…', '正在读取文稿…'));
  message.setAttribute('role', 'status');
  root.replaceChildren(message);
  if (!params.get('fileId') || window.parent === window) {
    message.textContent = t('Open a Lattice document from BitOS.', '请从 BitOS 打开 Lattice 文稿。');
    return;
  }
  try {
    const { result, loaded, layouts } = await loadSnapshot();
    if (!loaded) {
      message.textContent = t('This earlier document is read-only.', '旧版文稿为只读。');
      const legacy = element('article', 'editor-legacy');
      legacy.append(element('h1', '', result.body.document.title));
      for (const slide of result.body.document.slides ?? []) {
        legacy.append(element('h2', '', slide.title), element('p', '', slide.body));
      }
      root.append(legacy);
      return;
    }
    installProjectionStyles(result.body.projection);
    applyPalette(loaded);
    if (launchPresentation) {
      const target = element('main', 'editor-presentation-mount');
      root.replaceChildren(target);
      await present(target, loaded);
    } else {
      editor(result.body, loaded, result.actions ?? ['read'], layouts);
    }
  } catch (error) {
    message.textContent = report(error);
    root.replaceChildren(message, button(t('Retry', '重试'), open));
  }
}
void open();
