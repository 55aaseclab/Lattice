// This example exercises the local storage and renderer with generated data.
// It has no network transport or command-line inputs.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaffoldNative, validateNative, projectNative } from '../../packages/cli/src/authoring/index.mjs';
import { SlidesStore, hash } from '../../src/business/store.mjs';

const title = 'Community garden schedule';
const source = { instanceId: 'example-origin', teamId: 'garden', fileId: 'source-file', resourceId: 'source-deck' };
const target = { instanceId: 'example-target', teamId: 'volunteers', fileId: 'target-file', resourceId: 'target-deck' };
const transferId = 'garden-transfer';
const archivedProject = 'LATTICE_PORTAL_SOURCE';
const notes = 'Mention the volunteer meeting. Bring water & maps.';
const audioPath = 'assets/audio/narration.wav';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8mQAAAAASUVORK5CYII=', 'base64');

function silentWave() {
  const wave = Buffer.alloc(1644);
  wave.write('RIFF');
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  return wave;
}

// These in-memory fixtures are trusted JSON. Production parsing must enforce
// RFC 8785 constraints, size limits and duplicate key rejection.
function canonical(value) {
  if (value === null || typeof value !== 'object') {
    assert(value !== undefined, 'Fixture values must be representable as JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
const digest = value => hash(canonical(value));
const findReferences = (deck, assets) => {
  const ids = new Set();
  const entries = new Map(assets.map(asset => [asset.assetId, asset]));
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.kind === 'image') {
      assert(entries.has(value.assetId), 'INVALID_ASSET_REFERENCE');
      ids.add(value.assetId);
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(deck.content);
  for (const track of deck.timeline?.audioTracks ?? []) {
    const matches = assets.filter(asset => track.src === './' + asset.nativePath && asset.mimeType.startsWith('audio/'));
    assert.equal(matches.length, 1, 'INVALID_ASSET_REFERENCE');
    ids.add(matches[0].assetId);
  }
  return ids;
};
function invoke(store, scope, operation, options = {}) {
  const { actions = ['read'], input = {}, ...request } = options;
  return store.invoke({ operation, spaceId: scope.teamId, resourceId: scope.resourceId, input, ...request }, {
    spaceId: scope.teamId, bitosFileId: scope.fileId, resources: [scope.resourceId],
    userId: 'example-user', clientId: 'example-transfer', requestId: 'example-request',
    action: actions[0], actionsGranted: actions, expiresAt: Date.now() + 30000,
  });
}

async function createPackage(store, query) {
  const { expectedRevision, includeNotes, notesAllowed, portal = false } = query;
  assert(!portal, archivedProject);
  assert(!includeNotes || notesAllowed, 'NOTES_REQUIRED');
  const state = await store.read();
  const document = state.documents[source.resourceId];
  assert.equal(document.revision, expectedRevision, 'REVISION_CONFLICT');
  const { templateId, templateVars, content, language, paletteId, timeline, manifest } = document;
  const { templateIdentity } = await scaffoldNative({ deckId: document.deckId, title: document.title, templateId, templateVars });
  const assets = document.assets.map(({ id, ...asset }) => ({ assetId: id, ...asset })).sort((a, b) => a.assetId.localeCompare(b.assetId));
  const deck = {
    title: document.title, language, templateVars, content: { slides: content.slides },
    manifestOverrides: { fps: manifest.fps },
    ...(paletteId === undefined ? {} : { paletteId }),
    ...(timeline === undefined ? {} : { timeline }),
  };
  const references = findReferences(deck, assets);
  assert(includeNotes || !assets.some(asset => asset.notesSensitive && references.has(asset.assetId)), 'NOTES_REQUIRED');
  if (includeNotes) deck.notes = document.notes;
  const packageManifest = {
    schema: 'lattice.source-package.v1',
    source: { ...source, revision: document.revision },
    template: templateIdentity,
    deck,
    notesIncluded: includeNotes,
    assets: assets.filter(asset => includeNotes || !asset.notesSensitive),
    sourceState: { locked: document.locked, archived: document.archived, publication: manifest.publication },
  };
  const blobs = new Map();
  for (const asset of packageManifest.assets) {
    if (!blobs.has(asset.sha256)) blobs.set(asset.sha256, await store.readBlob(asset.sha256));
  }
  const json = canonical(packageManifest);
  return { manifest: JSON.parse(json), packageSha256: hash(json), blobs };
}

// This models a prepared and approved target handoff for the fixture,
// including an atomic draft and receipt in one target SQLite transaction.
async function restore(store, pack, { teamId = target.teamId, notesAllowed = true } = {}) {
  assert.equal(teamId, target.teamId, 'FORBIDDEN');
  const { manifest, packageSha256, blobs } = pack;
  assert.equal(digest(manifest), packageSha256, 'PACKAGE_DIGEST_MISMATCH');
  assert(!manifest.notesIncluded || notesAllowed, 'NOTES_REQUIRED');
  return store.transaction(async state => {
    const prior = state.receipts[transferId];
    if (prior) {
      assert.equal(prior.packageSha256, packageSha256, 'IDEMPOTENCY_CONFLICT');
      return prior;
    }
    const { deck, template, assets } = manifest;
    findReferences(deck, assets);
    const parameters = { title: deck.title, templateId: template.templateId, templateVars: deck.templateVars };
    const from = await scaffoldNative({ ...parameters, deckId: manifest.source.resourceId });
    assert.deepEqual(from.templateIdentity, template, 'TEMPLATE_MISMATCH');
    for (const asset of assets) {
      const bytes = blobs.get(asset.sha256);
      assert(bytes && bytes.length === asset.byteLength && hash(bytes) === asset.sha256, 'ASSET_DIGEST_MISMATCH');
    }
    const restored = await scaffoldNative({ ...parameters, deckId: target.resourceId });
    const ids = new Map();
    const attached = [];
    for (const { assetId, ...asset } of assets) {
      const id = 'asset-' + digest([target.resourceId, assetId]);
      ids.set(assetId, id);
      attached.push({ id, ...asset });
      await store.putBlob(blobs.get(asset.sha256));
      state.assets[id] = { id, ...asset, deckId: target.resourceId, blob: asset.sha256, staged: false };
    }
    const content = structuredClone(deck.content);
    for (const slide of content.slides) {
      // The generated fixture has image nodes only in bodyNodes.
      for (const node of slide.bodyNodes ?? []) node.assetId = ids.get(node.assetId);
    }
    const document = {
      ...restored, schema: 'lattice.business.native.v1', schemaVersion: 2,
      deckId: target.resourceId, title: deck.title, language: deck.language,
      revision: '1', content, notes: deck.notes ?? {}, timeline: deck.timeline, paletteId: deck.paletteId,
      manifest: { ...restored.manifest, ...deck.manifestOverrides, publication: { audience: 'private' } },
      assets: attached, locked: false, archived: false,
    };
    await validateNative(document);
    await projectNative(document, { includeNotes: manifest.notesIncluded });
    state.documents[target.resourceId] = document;
    state.versions[target.resourceId] = [{ revision: '1', document, operation: 'import_package' }];
    const receipt = { transferId, packageSha256, sourceRevision: manifest.source.revision,
      fileId: target.fileId, resourceId: target.resourceId, revision: '1' };
    state.receipts[transferId] = receipt;
    return receipt;
  });
}

const root = await mkdtemp(join(await realpath(tmpdir()), 'lattice-package-fixture-'));
try {
  const origin = new SlidesStore(join(root, 'origin.sqlite'), { spaceId: source.teamId });
  const destination = new SlidesStore(join(root, 'destination.sqlite'), { spaceId: target.teamId });
  await invoke(origin, source, 'create_deck', {
    actions: ['create'], idempotencyKey: 'create', input: { title, templateId: 'simple-light', language: 'en' },
  });
  const initial = await invoke(origin, source, 'read_deck');
  const page = initial.document.content.slides.find(slide => slide.layout === 'title-body').id;
  const media = [
    { id: 'picture-one', bytes: image, mimeType: 'image/png' },
    { id: 'picture-two', bytes: image, mimeType: 'image/png' },
    { id: 'narration', bytes: silentWave(), mimeType: 'audio/wav', notesSensitive: true, nativePath: audioPath },
  ];
  await origin.transaction(async state => {
    for (const { bytes, ...mediaFields } of media) {
      const sha256 = await origin.putBlob(bytes);
      const asset = { ...mediaFields, sha256, byteLength: bytes.length, rights: 'synthetic', sourceLabel: 'fixture' };
      state.assets[asset.id] = { ...asset, deckId: source.resourceId, blob: sha256, staged: false };
      state.documents[source.resourceId].assets.push(asset);
    }
  });

  const apply = (store, scope, operations, expectedRevision, idempotencyKey) =>
    invoke(store, scope, 'apply_edits', { actions: ['update', 'read', 'notes'], expectedRevision, idempotencyKey, input: { operations } });
  const imageNodes = media.slice(0, 2).map(({ id }) => ({ kind: 'image', assetId: id, alt: 'Synthetic garden icon' }));
  const edited = await apply(origin, source, [
    { kind: 'set_content_field', slideId: page, fieldPath: ['bodyNodes'], value: imageNodes },
    { kind: 'set_notes', slideId: page, notes },
    { kind: 'set_palette', paletteId: 'alpine-blue' },
    { kind: 'add_slide', afterSlideId: page, slide: {
      id: 'garden-sections', layout: 'title-body-split', title: 'Garden sections', left: 'Vegetables', right: 'Flowers',
    } },
  ], '1', 'notes-and-images');
  const publicPack = await createPackage(origin, { expectedRevision: edited.revision, includeNotes: false });
  assert.equal(publicPack.manifest.assets.length, 2);
  assert.equal(publicPack.blobs.size, 1);
  assert(!Object.hasOwn(publicPack.manifest.deck, 'notes'));
  assert(!canonical(publicPack.manifest).includes(notes));
  const timeline = { schema: 'lattice.timeline.v1', audioTracks: [{ id: 'narration', src: './' + audioPath, startFrame: 0 }] };
  const changed = await apply(origin, source, [{ kind: 'set_timeline', timeline }], edited.revision, 'timeline');
  const options = { expectedRevision: changed.revision, includeNotes: true, notesAllowed: true };
  await assert.rejects(createPackage(origin, { ...options, expectedRevision: '1' }), /REVISION_CONFLICT/);
  await assert.rejects(createPackage(origin, { ...options, notesAllowed: false }), /NOTES_REQUIRED/);
  await assert.rejects(createPackage(origin, { ...options, includeNotes: false }), /NOTES_REQUIRED/);
  await assert.rejects(createPackage(origin, { ...options, portal: true }), /LATTICE_PORTAL_SOURCE/);
  const pack = await createPackage(origin, options);
  assert.equal(pack.blobs.size, 2);
  assert.equal((await createPackage(origin, options)).packageSha256, pack.packageSha256);
  await assert.rejects(restore(destination, pack, { teamId: 'unrelated' }), /FORBIDDEN/);
  await assert.rejects(restore(destination, pack, { notesAllowed: false }), /NOTES_REQUIRED/);
  const incompatible = structuredClone(pack);
  incompatible.manifest.template.themeVersion++;
  await assert.rejects(restore(destination, incompatible), /PACKAGE_DIGEST_MISMATCH/);
  incompatible.packageSha256 = digest(incompatible.manifest);
  await assert.rejects(restore(destination, incompatible), /TEMPLATE_MISMATCH/);
  const damaged = { ...pack, blobs: new Map(pack.blobs) };
  damaged.blobs.set(hash(image), Buffer.alloc(image.length));
  await assert.rejects(restore(destination, damaged), /ASSET_DIGEST_MISMATCH/);
  assert.equal(Object.keys((await destination.read()).documents).length, 0);
  const [first, replay] = await Promise.all([restore(destination, pack), restore(destination, pack)]);
  assert.deepEqual(first, replay);
  assert.equal(first.revision, '1');
  assert.equal(first.sourceRevision, '3');
  await assert.rejects(restore(destination, publicPack), /IDEMPOTENCY_CONFLICT/);
  const read = await invoke(destination, target, 'read_deck', { actions: ['read', 'notes'], input: { includeNotes: true } });
  const original = await invoke(origin, source, 'read_deck', { actions: ['read', 'notes'], input: { includeNotes: true } });
  assert.notEqual(read.projection.templateIdentity.scaffoldSha256, original.projection.templateIdentity.scaffoldSha256);
  assert.equal(read.document.notes[page], notes);
  assert.equal(read.document.paletteId, original.document.paletteId);
  assert.deepEqual(read.projection.manifest.routes, original.projection.manifest.routes);
  assert.deepEqual(read.projection.timeline.audioTracks, original.projection.timeline.audioTracks);
  assert.deepEqual(read.document.content.slides.map(slide => slide.layout), original.document.content.slides.map(slide => slide.layout));
  assert(new Set(read.document.content.slides.map(slide => slide.layout)).size >= 3);
  const renderMarkup = projection => projection.slideDefinitions.map(slide =>
    slide.html.replace(/lattice-asset:[a-z0-9-]+/g, 'lattice-asset:picture'));
  assert.deepEqual(renderMarkup(read.projection), renderMarkup(original.projection));
  assert.equal(read.projection.styles, original.projection.styles);
  const pictures = read.document.assets.filter(asset => asset.mimeType === 'image/png');
  assert.equal(pictures.length, 2);
  assert.notEqual(pictures[0].id, pictures[1].id);
  assert.equal(pictures[0].sha256, pictures[1].sha256);
  assert.equal(hash(await destination.readBlob(pictures[0].sha256)), hash(image));
  assert.equal((await invoke(destination, target, 'read_deck')).document.notes, undefined);
  const attachedAudio = read.document.assets.find(asset => asset.notesSensitive);
  await assert.rejects(invoke(destination, target, 'get_artifact', { input: { assetId: attachedAudio.id } }), /FORBIDDEN/);
  const restoredAudio = await invoke(destination, target, 'get_artifact', {
    actions: ['read', 'notes'], input: { assetId: attachedAudio.id, mode: 'inline' },
  });
  assert.equal(hash(Buffer.from(restoredAudio.artifact.base64, 'base64')), hash(silentWave()));
  const newTitle = 'Garden roster for the destination';
  const saved = await apply(destination, target, [{ kind: 'set_metadata', patch: { title: newTitle } }], '1', 'target-edit');
  assert.equal(saved.revision, '2');
  assert.deepEqual(await restore(destination, pack), first);
  assert.equal((await invoke(destination, target, 'read_deck')).document.title, newTitle);
  assert.equal((await invoke(origin, source, 'read_deck')).document.title, title);
  console.log('Synthetic round trip passed: native asset and notes scopes, revision pinning, blob checks, replay, target edit and source isolation.');
} finally {
  await rm(root, { recursive: true, force: true });
}
