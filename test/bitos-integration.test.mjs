import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBitOSServer } from '../src/business/bitos-server.mjs';
import { BusinessService } from '../src/business/server.mjs';
import { hash } from '../src/business/store.mjs';

test('BitOS signatures bind tool, team, file and content while native revisions survive retries and conflicts', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'lattice-bitos-test-'));
  const key = randomBytes(32);
  const business = new BusinessService({
    key, spaces: { 'team-one': join(directory, 'one.sqlite'), 'team-two': join(directory, 'two.sqlite') },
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
      requestId: randomUUID(), name, actions, bodyHash: hash(raw), expiresAt: Date.now() + 20000,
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
  assert.equal(manifest.tools.length, 10);
  assert.equal(manifest.sourcePackage, 'lattice.source-package.v1');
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
  assert.equal((await invoke('read_deck', ['read'], {}, {}, { expiresAt: Date.now() - 1 })).status, 401);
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
  const sourceStore = business.stores.get('team-one');
  const sha256 = await sourceStore.putBlob(image);
  await sourceStore.transaction(async state => {
    const asset = { id: 'garden-icon', sha256, byteLength: image.length, mimeType: 'image/png', rights: 'synthetic', sourceLabel: 'test' };
    state.assets[asset.id] = { ...asset, deckId: binding.resourceId, blob: sha256, staged: false };
    state.documents[binding.resourceId].assets.push(asset);
  });
  const page = (await invoke('read_deck', ['read'])).body.document.content.slides.find(slide => slide.layout === 'title-body');
  const withPicture = await invoke('apply_edits', ['read', 'update'], {
    operations: [{ kind: 'set_content_field', slideId: page.id, fieldPath: ['bodyNodes'],
      value: [{ kind: 'image', assetId: 'garden-icon', alt: 'Garden icon' }] }],
  }, { expectedRevision: '2', idempotencyKey: 'add-garden-icon' });
  assert.equal(withPicture.status, 200, JSON.stringify(withPicture.body));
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
  const stage = await invoke('stage_package_part', ['create'], part, target);
  assert.equal(stage.status, 200, JSON.stringify(stage.body));
  assert.deepEqual(await invoke('stage_package_part', ['create'], part, target), stage);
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
  assert.notEqual(node.assetId, 'garden-icon');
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
});
