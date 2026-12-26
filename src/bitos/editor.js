import '@55aaseclab/lattice-runtime/themes/simple-light/styles.css';
import '@55aaseclab/lattice-runtime/themes/simple-light/presets.css';
import { defaultPalette, palettes } from '@55aaseclab/lattice-runtime/themes/simple-light/palettes';
import { applyThemeTokens, resolveTheme } from '../../packages/runtime/src/renderer/theme.js';
import { createSlideRuntime } from '@55aaseclab/lattice-runtime/slide-runtime';
import { installProjectionStyles } from '../business/compiler.mjs';
import { t } from '../../packages/runtime/src/renderer/locale.js';
import { canEdit, loadProjection, readSnapshot, report } from './document.js';
import { invoke, newKey } from './bridge.js';
import './editor.css';

const textFields = {
  title: t('Title', '标题'), subtitle: t('Subtitle', '副标题'), body: t('Body', '正文'),
  left: t('Left column', '左栏'), right: t('Right column', '右栏'), footnote: t('Footnote', '脚注'),
};
const layoutNames = {
  'title-body': t('Title and body', '标题和正文'),
  'title-slide': t('Title slide', '标题页'),
  'section-header': t('Section header', '章节页'),
};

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

function applyPalette(root, deck) {
  applyThemeTokens(resolveTheme(palettes, deck.paletteId, defaultPalette), { root });
  root.dataset.latticeDeck = deck.id;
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

function editor(root, initial, initialDeck, initialActions, initialGuidance, previewUrl, initialSlideId) {
  let { document: source, revision } = initial;
  let deck = initialDeck;
  let actions = initialActions;
  let guidance = initialGuidance;
  let draft = structuredClone(source);
  let slideId = draft.content.slides.find(slide => slide.id === initialSlideId)?.id ?? draft.content.slides[0].id;
  let runtime;
  let busy = false;
  let conflict = false;
  let saveRequest;
  const changes = new Map();

  const shell = element('main', 'editor');
  const header = element('header', 'editor-header');
  const revisionLabel = element('span', 'editor-revision');
  const toolbar = element('div', 'editor-toolbar');
  const saveButton = button(t('Save', '保存'), save, 'editor-primary');
  const previewButton = button(t('Back to preview', '返回预览'), () => location.assign(previewUrl(slideId)));
  const discardButton = button(t('Discard changes', '放弃改动'), () => location.assign(previewUrl(slideId)));
  toolbar.append(discardButton, previewButton, saveButton);
  header.append(revisionLabel, toolbar);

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
  statusBar.append(status, reload);
  shell.append(header, body, statusBar);
  root.replaceChildren(shell);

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
    revisionLabel.textContent = t(`Revision ${revision}`, `修订 ${revision}`);
    saveButton.hidden = addButton.hidden = ordering.hidden = !canUpdate();
    saveButton.disabled = busy || conflict || !modified && !saveRequest;
    previewButton.disabled = busy || modified || Boolean(saveRequest);
    discardButton.hidden = !modified;
    discardButton.disabled = busy || Boolean(saveRequest);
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
    installProjectionStyles(result.body.projection);
    applyPalette(root, deck);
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
      const result = await readSnapshot(saved.revision, { includeNotes: true });
      replaceSnapshot(result, await loadProjection(result.body.projection, result.actions?.includes('notes')));
      setStatus(t(`Saved revision ${revision}`, `已保存修订 ${revision}`));
    } catch (error) {
      conflict = !committed && error.message === 'REVISION_CONFLICT';
      if (!committed && error.status >= 400 && error.status < 500) saveRequest = undefined;
      setStatus(committed ? t('Revision saved. Press Save to reload the saved revision.', '修订已保存。点击保存重新读取。') : report(error, { hasDraft: true }), true);
    } finally {
      busy = false;
      refreshControls();
    }
  }

  async function discard() {
    busy = true;
    refreshControls();
    try {
      const result = await readSnapshot(undefined, { includeNotes: true });
      guidance = await getGuidance(result);
      replaceSnapshot(result, await loadProjection(result.body.projection, result.actions?.includes('notes')));
      setStatus(t(`Opened revision ${revision}`, `已打开修订 ${revision}`));
    } catch (error) {
      setStatus(report(error), true);
    } finally {
      busy = false;
      refreshControls();
    }
  }

  selectSlide(slideId);
  setStatus(source.locked ? t('Content locked', '内容已锁定') : canUpdate() ? t('All changes saved', '已保存所有改动') : t('Read-only access', '只读权限'));
}

async function getGuidance(result) {
  if (!canEdit(result)) return undefined;
  const { body } = await invoke('get_slot_guidance');
  return body.revision === result.body.revision ? body : undefined;
}

export async function openEditor(root, result, deck, previewUrl, slideId) {
  const guidance = await getGuidance(result);
  applyPalette(root, deck);
  editor(root, result.body, deck, result.actions, guidance, previewUrl, slideId);
}
