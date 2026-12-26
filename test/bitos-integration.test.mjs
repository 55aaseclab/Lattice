import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBitOSServer } from '../src/business/bitos-server.mjs';
import { BusinessService } from '../src/business/server.mjs';
import { hash } from '../src/business/store.mjs';

test('BitOS signatures bind tool, team, file and content while native revisions survive retries and conflicts', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'lattice-bitos-test-'));
  const key = randomBytes(32);
  let now = Date.now();
  const business = new BusinessService({
    key, spaces: { 'team-one': join(directory, 'one.sqlite'), 'team-two': join(directory, 'two.sqlite') },
    now: () => now,
    renderer: async ({ options }) => ({
      artifacts: options.slideIds.map(slideId => ({
        buffer: Buffer.from('synthetic preview'), mimeType: 'image/png', format: 'png',
        fileName: `${slideId}.png`, slideId,
      })),
    }),
  });
  const server = createBitOSServer({ business });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = '/api/bitos/invoke';
  const binding = { fileId: 'file-one', resourceId: 'deck-one' };
  async function invoke(operation, actions, input = {}, options = {}, claimOverrides = {}, tamper = false) {
    const name = `slides_${operation}`;
    const request = {
      teamId: 'team-one', name, input, ...binding, ...options,
    };
    const raw = JSON.stringify(request);
    const claims = {
      v: 1, appId: 'lattice', method: 'POST', path, userId: 'person-one', clientId: 'bitos-mcp',
      teamId: request.teamId, fileId: request.fileId, resourceId: request.resourceId,
      requestId: randomUUID(), name, actions, bodyHash: hash(raw), expiresAt: now + 20000,
      ...claimOverrides,
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signature = createHmac('sha256', key).update(payload).digest('base64url');
    const response = await fetch(base + path, {
      method: 'POST', body: tamper ? raw + ' ' : raw,
      headers: { 'Content-Type': 'application/json', 'X-BitOS-Assertion': `${payload}.${signature}` },
    });
    return { status: response.status, body: await response.json() };
  }

  const manifest = await fetch(base + '/api/bitos/tools').then(response => response.json());
  assert.equal(manifest.appId, 'lattice');
  assert.equal(manifest.sourcePackage, 'lattice.source-package.v1');
  const stage = manifest.tools.find(tool => tool.name === 'slides_stage_image');
  assert.equal(stage.resource, 'file');
  assert.equal(stage.action, 'update');
  assert.equal(stage.readOnly, false);
  assert.deepEqual(stage.requiredActions, ['read']);
  assert.deepEqual(stage.inputSchema.required, ['fileId', 'expectedRevision', 'idempotencyKey', 'mimeType', 'data']);
  const apply = manifest.tools.find(tool => tool.name === 'slides_apply_edits');
  assert.deepEqual(apply.inputSchema.required, ['fileId', 'expectedRevision', 'idempotencyKey', 'operations']);
  assert.deepEqual(apply.requiredActions, ['read']);
  const template = await invoke('get_template', ['read'], { templateId: 'simple-light' }, { fileId: undefined, resourceId: undefined });
  assert.equal(template.body.template.id, 'simple-light');

  const create = { title: 'Community garden', templateId: 'simple-light', language: 'en' };
  const created = await invoke('create_deck', ['create'], create, { idempotencyKey: 'create-one' });
  assert.equal(created.status, 200);
  assert.equal(created.body.revision, '1');
  assert.equal((await invoke('create_deck', ['create'], create, { idempotencyKey: 'create-one' })).body.replayed, true);
  assert.deepEqual(await invoke('create_deck', ['create'], create, { idempotencyKey: 'create-one', fileId: 'file-two' }),
    { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });

  assert.equal((await invoke('read_deck', ['read'], {}, {}, { fileId: 'file-two' })).status, 403);
  assert.equal((await invoke('read_deck', ['read'], {}, {}, { name: 'slides_get_slot_guidance' })).status, 403);
  assert.equal((await invoke('read_deck', ['read'], {}, { teamId: 'team-two' })).status, 404);
  assert.equal((await invoke('read_deck', ['read'], {}, {}, { expiresAt: now - 1 })).status, 401);
  assert.equal((await invoke('read_deck', ['read'], {}, {}, {}, true)).status, 401);
  assert.equal((await invoke('read_deck', ['read'], { includeNotes: true })).status, 403);
  assert.equal((await invoke('read_deck', ['read'])).body.document.notes, undefined);

  const slideId = created.body.slideIds[0];
  const edits = { operations: [
    { kind: 'set_metadata', patch: { title: 'Garden planting plan' } },
    { kind: 'set_notes', slideId, notes: 'Mention the volunteer orientation.' },
  ] };
  const save = { expectedRevision: '1', idempotencyKey: 'save-one' };
  assert.equal((await invoke('apply_edits', ['read', 'update'], edits, save)).status, 403);
  assert.equal((await invoke('apply_edits', ['read', 'update', 'notes'], edits, save)).body.revision, '2');
  assert.equal((await invoke('apply_edits', ['read', 'update', 'notes'], edits, save)).body.replayed, true);
  assert.deepEqual(await invoke('apply_edits', ['read', 'update', 'notes'], edits, { ...save, idempotencyKey: 'save-two' }),
    { status: 409, body: { code: 'REVISION_CONFLICT', currentRevision: '2' } });
  assert.equal((await invoke('read_deck', ['read'], { revision: '1' })).body.document.title, create.title);
  assert.equal((await invoke('read_deck', ['read', 'notes'], { includeNotes: true })).body.document.notes[slideId], edits.operations[1].notes);

  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA9sAAAAASUVORK5CYII=', 'base64');
  const sha256 = hash(image);
  const upload = { mimeType: 'image/png', data: image.toString('base64'), rights: 'synthetic', sourceLabel: 'test' };
  const uploadOptions = { expectedRevision: '2', idempotencyKey: 'stage-garden-icon' };
  const updateActions = ['read', 'update'];
  assert.equal((await invoke('stage_image', ['read'], upload, uploadOptions)).status, 403);
  assert.equal((await invoke('stage_image', ['update'], upload, uploadOptions)).status, 403);
  assert.equal((await invoke('stage_image', updateActions, upload, { ...uploadOptions, teamId: 'team-two' })).status, 404);
  assert.equal((await invoke('stage_image', updateActions, upload, { ...uploadOptions, expectedRevision: '1' })).body.code, 'REVISION_CONFLICT');
  assert.equal((await invoke('stage_image', updateActions, { ...upload, mimeType: 'image/jpeg' }, uploadOptions)).body.code, 'INVALID_ASSET');
  assert.equal((await invoke('stage_image', updateActions, { ...upload, data: 'AA' }, uploadOptions)).body.code, 'INVALID_ASSET');
  const oversized = Buffer.alloc(512 * 1024 + 1).toString('base64');
  assert.equal((await invoke('stage_image', updateActions, { ...upload, data: oversized }, uploadOptions)).body.code, 'ASSET_TOO_LARGE');

  const staged = await invoke('stage_image', updateActions, upload, uploadOptions);
  assert.equal(staged.status, 200, JSON.stringify(staged.body));
  const { stagedAssetId, asset } = staged.body;
  const sourceStore = business.stores.get('team-one');
  assert.equal(asset.sha256, sha256);
  assert.equal(asset.byteLength, image.length);
  assert.deepEqual(await readFile(sourceStore.stagedImagePath(stagedAssetId)), image);
  await assert.rejects(sourceStore.readBlob(sha256), { code: 'ENOENT' });
  assert.equal(staged.body.revision, '2');
  assert.deepEqual((await invoke('stage_image', updateActions, upload, uploadOptions)).body, { ...staged.body, replayed: true });
  assert.equal((await invoke('stage_image', updateActions, { ...upload, sourceLabel: 'changed' }, uploadOptions)).body.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await invoke('get_artifact', ['read'], { assetId: stagedAssetId, mode: 'inline' })).status, 404);

  const page = (await invoke('read_deck', ['read'])).body.document.content.slides.find(slide => slide.layout === 'title-body');
  const pictureEdit = { operations: [
    { kind: 'attach_asset', stagedAssetId },
    { kind: 'set_content_field', slideId: page.id, fieldPath: ['bodyNodes'],
      value: [{ kind: 'image', assetId: stagedAssetId, alt: 'Garden icon' }] },
  ] };
  const pictureOptions = { expectedRevision: '2', idempotencyKey: 'add-garden-icon' };
  assert.equal((await invoke('apply_edits', updateActions, pictureEdit, pictureOptions, { userId: 'person-two' })).status, 404);
  const withPicture = await invoke('apply_edits', updateActions, pictureEdit, pictureOptions);
  assert.equal(withPicture.status, 200, JSON.stringify(withPicture.body));
  const attached = await invoke('get_artifact', ['read'], { assetId: stagedAssetId, mode: 'inline' });
  assert.equal(attached.status, 200);
  assert.deepEqual(Buffer.from(attached.body.artifact.base64, 'base64'), image);
  assert.deepEqual((await invoke('read_deck', ['read'], { revision: '2' })).body.document.assets, []);
  const frozenOptions = { expectedRevision: '3', idempotencyKey: 'freeze-garden' };
  const source = { instanceId: 'source-instance', includeNotes: false };
  assert.equal((await invoke('freeze_package', ['read'], source, frozenOptions)).status, 403);
  assert.equal((await invoke('freeze_package', ['read', 'export'], { ...source, includeNotes: true }, frozenOptions)).status, 403);
  const frozen = await invoke('freeze_package', ['read', 'export'], source, frozenOptions);
  assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
  const { manifestBase64, packageSha256 } = frozen.body;
  const decoded = JSON.parse(Buffer.from(manifestBase64, 'base64').toString());
  assert.equal(decoded.deck.notes, undefined);
  assert.equal(decoded.assets.length, 1);
  assert.equal(decoded.source.revision, '3');
  const frozenReplay = await invoke('freeze_package', ['read', 'export'], source, frozenOptions);
  assert.deepEqual(frozenReplay, frozen);

  const chunkQuery = { packageSha256, sha256, offset: 0, length: image.length };
  const chunk = await invoke('read_package_part', ['read', 'export'], chunkQuery);
  assert.equal(chunk.status, 200, JSON.stringify(chunk.body));
  assert.deepEqual(Buffer.from(chunk.body.base64, 'base64'), image);
  assert.equal((await invoke('read_package_part', ['read', 'export'], chunkQuery, { teamId: 'team-two' })).status, 404);

  const target = { teamId: 'team-two', fileId: 'target-file', resourceId: 'target-deck' };
  const receipt = { ...target, idempotencyKey: 'transfer-one' };
  const pack = { manifestBase64, packageSha256 };
  assert.equal((await invoke('restore_package', ['create'], pack, receipt)).body.code, 'PACKAGE_PART_MISSING');
  const part = { packageSha256, sha256, offset: 0, byteLength: image.length, base64: chunk.body.base64 };
  const packageStage = await invoke('stage_package_part', ['create'], part, target);
  assert.equal(packageStage.status, 200, JSON.stringify(packageStage.body));
  assert.deepEqual(await invoke('stage_package_part', ['create'], part, target), packageStage);
  const corrupt = { ...part, base64: Buffer.alloc(image.length).toString('base64') };
  assert.equal((await invoke('stage_package_part', ['create'], corrupt, target)).body.code, 'PACKAGE_PART_CONFLICT');
  const [restored, replay] = await Promise.all([
    invoke('restore_package', ['create'], pack, receipt),
    invoke('restore_package', ['create'], pack, receipt),
  ]);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored, replay);
  assert.equal(restored.body.sourceRevision, '3');
  const result = await invoke('read_deck', ['read', 'notes'], { includeNotes: true }, target);
  assert.equal(result.body.revision, '1');
  assert.equal(result.body.document.title, 'Garden planting plan');
  assert.deepEqual(result.body.document.notes, {});
  const node = result.body.document.content.slides.find(slide => slide.id === page.id).bodyNodes[0];
  assert.equal(node.assetId, result.body.document.assets[0].id);
  assert.notEqual(node.assetId, stagedAssetId);
  assert.equal((await invoke('read_deck', ['read'])).body.revision, '3');

  const multiChunk = Buffer.alloc(256 * 1024 + 16, 4);
  const multiTarget = { ...target, fileId: 'parts-file', resourceId: 'parts-deck' };
  const multiPart = { packageSha256, sha256: hash(multiChunk), byteLength: multiChunk.length };
  const addPart = (offset, bytes) => invoke('stage_package_part', ['create'],
    { ...multiPart, offset, base64: bytes.toString('base64') }, multiTarget);
  const first = await addPart(0, multiChunk.subarray(0, 256 * 1024));
  assert.equal(first.status, 200);
  const failed = await addPart(256 * 1024, Buffer.alloc(16, 5));
  assert.equal(failed.body.code, 'ASSET_DIGEST_MISMATCH');
  const recovered = await addPart(256 * 1024, multiChunk.subarray(256 * 1024));
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.assetVerified, true);

  const orphan = { ...target, fileId: 'orphan-file', resourceId: 'orphan-deck' };
  const orphanReceipt = { ...orphan, idempotencyKey: 'transfer-orphan' };
  assert.equal((await invoke('stage_package_part', ['create'], part, orphan)).status, 200);
  assert.equal((await invoke('restore_package', ['create'], pack, orphanReceipt)).status, 200);
  const abort = { packageSha256, abort: true };
  const cancelled = await invoke('restore_package', ['create'], abort, orphanReceipt);
  assert.equal(cancelled.body.abandoned, true);
  assert.deepEqual(await invoke('restore_package', ['create'], abort, orphanReceipt), cancelled);
  assert.equal((await invoke('read_deck', ['read'], {}, orphan)).status, 404);
  assert.equal((await invoke('restore_package', ['create'], pack, orphanReceipt)).body.code, 'PACKAGE_ABANDONED');
  assert.equal((await invoke('read_deck', ['read'], {}, target)).body.revision, '1');

  const unused = await invoke('stage_image', updateActions, upload, { expectedRevision: '3', idempotencyKey: 'stage-unused' });
  assert.equal(unused.status, 200);
  now = unused.body.expiresAt;
  await sourceStore.pruneStagedImages();
  await assert.rejects(readFile(sourceStore.stagedImagePath(unused.body.stagedAssetId)), { code: 'ENOENT' });
  await assert.rejects(readFile(sourceStore.stagedImagePath(stagedAssetId)), { code: 'ENOENT' });
  assert.equal(Object.hasOwn((await sourceStore.read()).assets, unused.body.stagedAssetId), false);
  assert.deepEqual(await sourceStore.readBlob(sha256), image);

  const layoutBinding = { fileId: 'layout-file', resourceId: 'layout-deck' };
  const layoutRequest = (expectedRevision, idempotencyKey) => ({ ...layoutBinding, expectedRevision, idempotencyKey });
  const layoutDeck = await invoke('create_deck', ['create'], create,
    { ...layoutBinding, idempotencyKey: 'create-layout-deck' });
  assert.equal(layoutDeck.status, 200);
  const overviewId = layoutDeck.body.slideIds[1];
  const layoutImage = await invoke('stage_image', updateActions, upload, layoutRequest('1', 'stage-layout-image'));
  assert.equal(layoutImage.status, 200);
  const layoutAssetId = layoutImage.body.stagedAssetId;
  const stops = ['open', 'detail'];
  const timeline = {
    schema: 'lattice.timeline.v1',
    slides: { [overviewId]: { durationFrames: 30, stops: { open: { frame: 0 }, detail: { frame: 12 } } } },
  };
  const speakerNote = 'Explain the two parts of the exercise.';
  const layoutSetup = await invoke('apply_edits', ['read', 'update', 'notes'], { operations: [
    { kind: 'attach_asset', stagedAssetId: layoutAssetId },
    { kind: 'set_content_field', slideId: overviewId, fieldPath: ['bodyNodes'],
      value: [{ kind: 'image', assetId: layoutAssetId, alt: 'Garden icon' }] },
    { kind: 'set_content_field', slideId: overviewId, fieldPath: ['stops'], value: stops },
    { kind: 'set_notes', slideId: overviewId, notes: speakerNote },
    { kind: 'set_timeline', timeline },
  ] }, layoutRequest('1', 'setup-layout-deck'));
  assert.equal(layoutSetup.status, 200, JSON.stringify(layoutSetup.body));

  // Imported documents can retain a manifest timeline alongside the current document timeline.
  const manifestTimeline = structuredClone(timeline);
  manifestTimeline.slides[overviewId].durationFrames = 36;
  await sourceStore.transaction(state => {
    state.documents[layoutBinding.resourceId].manifest.timeline = manifestTimeline;
  });

  const titlePage = 'title-slide';
  const guideInput = { slideId: overviewId, targetLayout: titlePage };
  const guide = await invoke('get_slot_guidance', ['read'], guideInput, layoutBinding);
  assert.equal(guide.status, 200, JSON.stringify(guide.body));
  assert.deepEqual(guide.body.layoutChange, {
    slideId: overviewId, sourceLayout: 'title-body', targetLayout: titlePage,
    preservedFields: ['id', 'stops', 'title'], droppedFields: ['body', 'bodyNodes'], requiredFields: [],
  });
  assert.deepEqual(guide.body.layoutEdit, {
    kind: 'change_slide_layout', slideId: overviewId, layout: titlePage, dropFields: ['body', 'bodyNodes'],
  });
  assert.equal((await invoke('get_slot_guidance', ['read'], { targetLayout: titlePage }, layoutBinding)).body.code,
    'INVALID_INPUT');
  assert.equal((await invoke('get_slot_guidance', ['read'], guideInput, { ...layoutBinding, teamId: 'team-two' })).status, 404);

  const { dropFields: plannedDrops, ...plannedChange } = guide.body.layoutEdit;
  const change = { ...plannedChange, fields: { title: 'Community Garden', subtitle: 'New member training' } };
  const layoutEdits = dropFields => ({ operations: [
    { kind: 'set_metadata', patch: { title: 'Training outline' } },
    { ...change, ...(dropFields === undefined ? {} : { dropFields }) },
  ] });
  const changeOptions = layoutRequest('2', 'change-overview-layout');
  for (const dropFields of [undefined, ['body'], ['body', 'bodyNodes', 'title']]) {
    const declined = await invoke('apply_edits', updateActions, layoutEdits(dropFields), changeOptions);
    assert.equal(declined.status, 409, JSON.stringify(declined.body));
    assert.equal(declined.body.code, 'LAYOUT_DROP_FIELDS_MISMATCH');
  }
  const overwriteStops = { operations: [
    { ...change, fields: { ...change.fields, stops: ['static'] }, dropFields: ['body', 'bodyNodes'] },
  ] };
  assert.equal((await invoke('apply_edits', updateActions, overwriteStops, changeOptions)).body.code, 'UNKNOWN_CONTENT_SLOT');
  const beforeLayoutChange = await invoke('read_deck', ['read', 'notes'], { includeNotes: true }, layoutBinding);
  assert.equal(beforeLayoutChange.body.revision, '2');
  assert.equal(beforeLayoutChange.body.document.title, create.title);
  assert.equal(beforeLayoutChange.body.document.content.slides[1].layout, 'title-body');
  assert.equal(beforeLayoutChange.body.document.notes[overviewId], speakerNote);

  const explicit = layoutEdits([...plannedDrops].reverse());
  assert.equal((await invoke('apply_edits', ['read'], explicit, changeOptions)).status, 403);
  const switched = await invoke('apply_edits', updateActions, explicit, changeOptions);
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.body.revision, '3');
  assert.deepEqual(switched.body.slideIds, layoutDeck.body.slideIds);
  assert.equal((await invoke('apply_edits', updateActions, explicit, changeOptions)).body.replayed, true);
  assert.equal((await invoke('apply_edits', updateActions, explicit, layoutRequest('2', 'stale-overview-layout'))).body.code,
    'REVISION_CONFLICT');
  const savedLayout = await invoke('read_deck', ['read', 'notes'], { includeNotes: true }, layoutBinding);
  assert.equal(savedLayout.status, 200);
  const { document, projection } = savedLayout.body;
  assert.deepEqual(document.content.slides[1], { id: overviewId, layout: titlePage, ...change.fields, stops });
  assert.deepEqual(document.notes, beforeLayoutChange.body.document.notes);
  assert.deepEqual(document.assets, beforeLayoutChange.body.document.assets);
  assert.deepEqual(document.timeline, timeline);
  assert.deepEqual(document.manifest.timeline, manifestTimeline);
  const rendered = projection.slideDefinitions.find(slide => slide.id === overviewId);
  assert.equal(rendered.durationFrames, 30);
  assert.match(rendered.html, /<h1>Community Garden<\/h1>/);
  assert.match(rendered.html, /New member training/);

  const renderActions = ['read', 'render'];
  const requested = { slideIds: [overviewId], width: '960' };
  const renderOptions = layoutRequest('3', 'preview-overview');
  assert.equal((await invoke('get_preview_reference', ['read'], {}, layoutBinding)).status, 403);
  assert.equal((await invoke('get_preview_reference', renderActions, {}, layoutBinding)).body.preview, null);
  const started = await invoke('preview', renderActions, requested, renderOptions);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const reference = { jobId: started.body.jobId };
  let job;
  for (let attempt = 0; attempt < 50; attempt++) {
    job = (await invoke('get_job', renderActions, reference, layoutBinding)).body;
    if (!['queued', 'running'].includes(job.status)) break;
    await wait(20);
  }
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  const previewPath = `/doc/${layoutBinding.fileId}?latticeSlide=${overviewId}`;
  assert.equal(job.previewPath, previewPath);
  assert.equal(job.artifacts[0].previewPath, previewPath);
  assert.equal(job.artifacts[0].slideId, overviewId);
  const latest = await invoke('get_preview_reference', renderActions, {}, layoutBinding);
  assert.deepEqual(latest.body.preview, { ...reference, slideId: overviewId, previewPath });
  const anotherUser = await invoke('get_preview_reference', renderActions, {}, layoutBinding, { userId: 'person-two' });
  assert.equal(anotherUser.body.preview, null);

  const newRevision = await invoke('apply_edits', updateActions, {
    operations: [{ kind: 'set_content_field', slideId: overviewId, fieldPath: ['title'], value: 'New garden plan' }],
  }, layoutRequest('3', 'update-after-preview'));
  assert.equal(newRevision.body.revision, '4');
  const afterEdit = await invoke('get_preview_reference', renderActions, {}, layoutBinding);
  assert.equal(afterEdit.body.revision, '4');
  assert.equal(afterEdit.body.preview, null);

});
