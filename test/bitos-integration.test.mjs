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
});
