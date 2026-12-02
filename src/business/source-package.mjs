import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import * as Native from '@55aaseclab/lattice-cli/authoring';
import { createContentLockRecord } from '@55aaseclab/lattice-runtime/content-lock';
import { idSchema, revisionSchema, nativeSlideSchema, templateVarsSchema } from './schema.mjs';
import { fail, hash } from './store.mjs';
import { validateMime } from './uploads.mjs';
import { beforeCommit, isDatabase } from '../sqlite-document.mjs';

export const sourcePackageVersion = 'lattice.source-package.v1';
const chunkBytes = 256 * 1024;
const manifestBytes = 1024 * 1024;
const assetBytes = 128 * 1024 * 1024;
const packageBytes = 256 * 1024 * 1024;
const transferLifetime = 60 * 60 * 1000;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const offsetSchema = z.number().int().min(0).max(assetBytes - 1);
const assetsSchema = z.object({
  assetId: idSchema,
  sha256: digestSchema,
  byteLength: z.number().int().min(1).max(assetBytes),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/mp4']),
  rights: z.string().max(200),
  sourceLabel: z.string().max(1000),
  nativePath: z.string().regex(/^assets\/(?:audio|images)\/[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/).optional(),
  notesSensitive: z.boolean().optional(),
}).strict();
const templateIdentitySchema = z.object({
  templateId: idSchema,
  adapterVersion: z.number().int().min(1),
  themeVersion: z.number().int().min(1),
  scaffoldSha256: digestSchema,
}).strict();
const manifestSchema = z.object({
  schema: z.literal(sourcePackageVersion),
  source: z.object({
    instanceId: idSchema, teamId: idSchema, fileId: idSchema, resourceId: idSchema, revision: revisionSchema,
  }).strict(),
  template: templateIdentitySchema,
  deck: z.object({
    title: z.string().min(1).max(200),
    language: z.string().min(1).max(24),
    templateVars: templateVarsSchema,
    content: z.object({ slides: z.array(nativeSlideSchema).min(1).max(100) }).strict(),
    manifestOverrides: z.object({
      fps: z.number().finite().positive().optional(),
      sources: z.unknown().optional(),
      references: z.unknown().optional(),
    }).strict(),
    paletteId: idSchema.optional(),
    timeline: z.unknown().optional(),
    notes: z.record(z.string()).optional(),
  }).strict(),
  notesIncluded: z.boolean(),
  assets: z.array(assetsSchema).max(1024),
  sourceState: z.object({
    archived: z.boolean(), locked: z.boolean(), publication: z.record(z.unknown()),
  }).strict(),
}).strict();

const transferInputs = {
  slides_freeze_package: z.object({ instanceId: idSchema, includeNotes: z.boolean().default(false) }).strict(),
  slides_read_package_part: z.object({
    packageSha256: digestSchema, sha256: digestSchema, offset: offsetSchema, length: z.number().int().min(1).max(chunkBytes),
  }).strict(),
  slides_stage_package_part: z.object({
    packageSha256: digestSchema, sha256: digestSchema, byteLength: z.number().int().min(1).max(assetBytes),
    offset: offsetSchema, base64: z.string().max(Math.ceil(chunkBytes / 3) * 4),
  }).strict(),
  slides_restore_package: z.union([
    z.object({ packageSha256: digestSchema, manifestBase64: z.string().max(Math.ceil(manifestBytes / 3) * 4) }).strict(),
    z.object({ packageSha256: digestSchema, abort: z.literal(true) }).strict(),
  ]),
};

export function isSourcePackageOperation(name) {
  return Object.hasOwn(transferInputs, name);
}

function parse(schema, input, code = 'INVALID_INPUT') {
  const result = schema.safeParse(input);
  if (!result.success) fail(400, code);
  return result.data;
}

function canonical(value, depth = 0) {
  if (depth > 48) fail(400, 'INVALID_MANIFEST');
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) fail(400, 'INVALID_MANIFEST');
      return canonical(key, depth + 1) + ':' + canonical(value[key], depth + 1);
    });
    return '{' + fields.join(',') + '}';
  }
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)
      || typeof value === 'string' && value.isWellFormed()) return JSON.stringify(value);
  fail(400, 'INVALID_MANIFEST');
}

function decodeBase64(text) {
  const buffer = Buffer.from(text, 'base64');
  if (!buffer.length || buffer.toString('base64') !== text) fail(400, 'INVALID_PACKAGE_ENCODING');
  return buffer;
}

function decodeManifest({ manifestBase64, packageSha256 }) {
  const buffer = decodeBase64(manifestBase64);
  if (buffer.length > manifestBytes || hash(buffer) !== packageSha256) fail(400, 'PACKAGE_DIGEST_MISMATCH');
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch {
    fail(400, 'INVALID_MANIFEST');
  }
  if (!Buffer.from(canonical(value)).equals(buffer)) fail(400, 'INVALID_MANIFEST');
  const manifest = parse(manifestSchema, value, 'INVALID_MANIFEST');
  if (manifest.notesIncluded !== (manifest.deck.notes !== undefined)) fail(400, 'INVALID_MANIFEST');
  if (manifest.sourceState.archived) fail(409, 'DECK_ARCHIVED');
  packageAssetLengths(manifest.assets);
  return manifest;
}

function packageAssetLengths(assets) {
  const lengths = new Map();
  const ids = new Set();
  let total = 0;
  for (const asset of assets) {
    if (ids.has(asset.assetId) || (lengths.has(asset.sha256) && lengths.get(asset.sha256) !== asset.byteLength)) {
      fail(400, 'INVALID_ASSET_REFERENCE');
    }
    ids.add(asset.assetId);
    if (!lengths.has(asset.sha256)) total += asset.byteLength;
    lengths.set(asset.sha256, asset.byteLength);
  }
  if (total > packageBytes) fail(413, 'PACKAGE_TOO_LARGE');
  return lengths;
}

function assetReferences(deck, assets, remap) {
  const used = new Set();
  const byId = new Map(assets.map(asset => [asset.assetId, asset]));
  const stack = [deck.content];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (value.kind === 'image') {
      const asset = byId.get(value.assetId);
      if (!asset || !asset.mimeType.startsWith('image/')) fail(400, 'INVALID_ASSET_REFERENCE');
      used.add(value.assetId);
      if (remap) value.assetId = remap.get(value.assetId);
    }
    stack.push(...Object.values(value));
  }
  for (const track of deck.timeline?.audioTracks ?? []) {
    const matches = assets.filter(asset => asset.nativePath && './' + asset.nativePath === track.src && asset.mimeType.startsWith('audio/'));
    if (matches.length !== 1) fail(400, 'INVALID_ASSET_REFERENCE');
    used.add(matches[0].assetId);
  }
  return used;
}

function requireActions(claims, actions) {
  if (actions.some(action => !claims.actions.includes(action))) fail(403, 'FORBIDDEN');
}

function validateLiveClaim(store, claims) {
  if (claims.expiresAt <= store.now()) fail(401, 'INVALID_ASSERTION');
}

function bindWriteExpiry(store, claims) {
  validateLiveClaim(store, claims);
  if (isDatabase(store.file)) beforeCommit(store.file, () => validateLiveClaim(store, claims));
}

const recordKey = (request, claims, ...parts) => hash([request.teamId, request.fileId, request.resourceId, claims.userId, ...parts]);
const stageKey = (request, input) => hash([request.teamId, request.fileId, request.resourceId, input.packageSha256]);
const stageDirectory = (store, key) => join(store.blobs, '.source-packages', key);
const partFile = (store, key, digest, offset) => join(stageDirectory(store, key), digest, String(offset));

async function pruneStages(store, state, now) {
  for (const [key, stage] of Object.entries(state.sourcePackageStages ?? {})) {
    if (stage.expiresAt > now || !digestSchema.safeParse(key).success) continue;
    await rm(stageDirectory(store, key), { recursive: true, force: true });
    delete state.sourcePackageStages[key];
  }
}

export async function cleanupSourcePackages(business) {
  await business.ready;
  for (const store of business.stores.values()) {
    const directory = join(store.blobs, '.source-packages');
    const onDisk = await readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const inspected = await store.read();
    const now = store.now();
    const expired = entries => Object.values(entries ?? {}).some(item => item.expiresAt <= now);
    if (!onDisk.length && !expired(inspected.sourcePackageStages) && !expired(inspected.sourcePackageExports)) continue;
    await store.transaction(async state => {
      await pruneStages(store, state, now);
      for (const [key, saved] of Object.entries(state.sourcePackageExports ?? {})) {
        if (saved.expiresAt <= now) delete state.sourcePackageExports[key];
      }
      for (const key of onDisk) {
        if (!digestSchema.safeParse(key).success || Object.hasOwn(state.sourcePackageStages ?? {}, key)) continue;
        const folder = stageDirectory(store, key);
        const info = await stat(folder).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (info && info.mtimeMs + transferLifetime <= now) await rm(folder, { recursive: true, force: true });
      }
    });
  }
}

async function freeze(store, request, claims, input) {
  requireActions(claims, ['read', 'export', ...(input.includeNotes ? ['notes'] : [])]);
  const expectedRevision = parse(revisionSchema, request.expectedRevision, 'REVISION_REQUIRED');
  const idempotencyKey = parse(idSchema, request.idempotencyKey, 'IDEMPOTENCY_REQUIRED');
  return store.transaction(async state => {
    bindWriteExpiry(store, claims);
    const now = store.now();
    const frozen = state.sourcePackageExports ??= {};
    for (const [key, prior] of Object.entries(frozen)) if (prior.expiresAt <= now) delete frozen[key];
    const key = recordKey(request, claims, 'freeze', idempotencyKey);
    const fingerprint = hash([expectedRevision, input]);
    if (frozen[key]) {
      if (frozen[key].fingerprint !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
      return frozen[key].result;
    }

    const document = Object.hasOwn(state.documents, request.resourceId) && state.documents[request.resourceId];
    if (!document) fail(404, 'NOT_FOUND');
    if (document.archived) fail(409, 'DECK_ARCHIVED');
    if (document.schema !== 'lattice.business.native.v1') fail(409, 'UNSUPPORTED_DOCUMENT_MODEL');
    if (document.revision !== expectedRevision) fail(409, 'REVISION_CONFLICT', 'Revision changed', { currentRevision: document.revision });
    if (Object.keys(document.manifest.routes ?? {}).some(route => route !== 'main')) fail(409, 'UNSUPPORTED_MANIFEST');
    const { title, language, templateId, templateVars, content, notes, paletteId, timeline, manifest } = document;
    const { templateIdentity, manifest: defaults } = await Native.scaffoldNative({ deckId: document.deckId, title, templateId, templateVars });
    const transferable = new Set(['id', 'title', 'fps', 'routes', 'publication', 'timeline', 'sources', 'references']);
    for (const name of Object.keys(manifest)) {
      if (!transferable.has(name) && (!Object.hasOwn(defaults, name) || hash(manifest[name]) !== hash(defaults[name]))) {
        fail(409, 'UNSUPPORTED_MANIFEST');
      }
    }
    const stored = document.assets.map(({ id, sha256, byteLength, mimeType, rights, sourceLabel, nativePath, notesSensitive }) => ({
      assetId: id, sha256, byteLength, mimeType, rights, sourceLabel,
      ...(nativePath === undefined ? {} : { nativePath }),
      ...(notesSensitive === undefined ? {} : { notesSensitive }),
    })).sort((a, b) => a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0);
    const deck = {
      title, language, templateVars, content: structuredClone(content),
      manifestOverrides: Object.fromEntries(['fps', 'sources', 'references'].filter(k => manifest[k] !== undefined).map(k => [k, manifest[k]])),
      ...(timeline ?? manifest.timeline ? { timeline: timeline ?? manifest.timeline } : {}),
      ...(paletteId === undefined ? {} : { paletteId }),
      ...(input.includeNotes ? { notes: notes ?? {} } : {}),
    };
    const used = assetReferences(deck, stored);
    if (!input.includeNotes && stored.some(asset => asset.notesSensitive && used.has(asset.assetId))) fail(403, 'NOTES_REQUIRED');
    const assets = stored.filter(asset => input.includeNotes || !asset.notesSensitive);
    const value = parse(manifestSchema, {
      schema: sourcePackageVersion,
      source: { instanceId: input.instanceId, teamId: request.teamId, fileId: request.fileId, resourceId: request.resourceId, revision: expectedRevision },
      template: templateIdentity,
      deck, assets, notesIncluded: input.includeNotes,
      sourceState: { locked: document.locked, archived: false, publication: manifest.publication ?? { audience: 'private' } },
    }, 'INVALID_MANIFEST');
    packageAssetLengths(assets);
    const bytes = Buffer.from(canonical(value));
    if (bytes.length > manifestBytes) fail(413, 'PACKAGE_TOO_LARGE');
    if (Object.keys(frozen).length >= 64) fail(429, 'PACKAGE_QUOTA');
    validateLiveClaim(store, claims);
    const result = { resourceId: request.resourceId, manifestBase64: bytes.toString('base64'), packageSha256: hash(bytes) };
    frozen[key] = {
      fingerprint, result, teamId: request.teamId, fileId: request.fileId, userId: claims.userId,
      expiresAt: now + transferLifetime, notesIncluded: input.includeNotes, assets: Object.fromEntries(packageAssetLengths(assets)),
    };
    return result;
  });
}

async function readPart(store, request, claims, input) {
  requireActions(claims, ['read', 'export']);
  const state = await store.read();
  const record = Object.values(state.sourcePackageExports ?? {}).find(item =>
    item.expiresAt > store.now() && item.teamId === request.teamId && item.fileId === request.fileId
    && item.userId === claims.userId && item.result.resourceId === request.resourceId
    && item.result.packageSha256 === input.packageSha256);
  if (!record || !Object.hasOwn(record.assets, input.sha256)) fail(404, 'NOT_FOUND');
  if (record.notesIncluded) requireActions(claims, ['notes']);
  const bytes = await store.readBlob(input.sha256);
  if (bytes.length !== record.assets[input.sha256]) fail(409, 'ASSET_DIGEST_MISMATCH');
  if (input.offset >= bytes.length || input.offset + input.length > bytes.length) fail(400, 'INVALID_PACKAGE_PART');
  validateLiveClaim(store, claims);
  return { resourceId: request.resourceId, base64: bytes.subarray(input.offset, input.offset + input.length).toString('base64'),
    offset: input.offset, byteLength: input.length };
}

async function stagePart(store, request, claims, input) {
  requireActions(claims, ['create']);
  const bytes = decodeBase64(input.base64);
  if (input.offset >= input.byteLength || input.offset % chunkBytes !== 0 ||
      bytes.length !== Math.min(chunkBytes, input.byteLength - input.offset)) fail(400, 'INVALID_PACKAGE_PART');
  const key = stageKey(request, input);
  return store.transaction(async state => {
    bindWriteExpiry(store, claims);
    const now = store.now();
    await pruneStages(store, state, now);
    if (Object.hasOwn(state.documents, request.resourceId)) fail(409, 'ALREADY_EXISTS');
    const stages = state.sourcePackageStages ??= {};
    if (!stages[key] && Object.keys(stages).length >= 16) fail(429, 'PACKAGE_QUOTA');
    const stage = stages[key] ??= { expiresAt: now + transferLifetime, assets: {} };
    const asset = stage.assets[input.sha256] ??= { length: input.byteLength, offsets: {}, verified: false };
    if (asset.length !== input.byteLength) fail(409, 'PACKAGE_PART_CONFLICT');
    if (Object.values(stage.assets).reduce((total, entry) => total + entry.length, 0) > packageBytes) fail(413, 'PACKAGE_TOO_LARGE');
    const path = partFile(store, key, input.sha256, input.offset);
    await mkdir(join(stageDirectory(store, key), input.sha256), { recursive: true, mode: 0o700 });
    const temporary = path + '.' + randomUUID() + '.part';
    let linked = false;
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      try {
        await link(temporary, path);
        linked = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!(await readFile(path)).equals(bytes)) fail(409, 'PACKAGE_PART_CONFLICT');
      }
      asset.offsets[input.offset] = true;
      if (!asset.verified && Object.keys(asset.offsets).length === Math.ceil(asset.length / chunkBytes)) {
        await assembleAsset(store, key, input.sha256, asset.length);
        asset.verified = true;
      }
      validateLiveClaim(store, claims);
    } catch (error) {
      if (linked) await rm(path, { force: true });
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    return { resourceId: request.resourceId, sha256: input.sha256, offset: input.offset, byteLength: bytes.length,
      assetVerified: asset.verified };
  });
}

async function assembleAsset(store, key, digest, length) {
  const bytes = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length; offset += chunkBytes) {
    const chunk = await readFile(partFile(store, key, digest, offset)).catch(error => {
      if (error.code === 'ENOENT') fail(409, 'PACKAGE_PART_MISSING');
      throw error;
    });
    if (chunk.length !== Math.min(chunkBytes, length - offset)) fail(409, 'ASSET_DIGEST_MISMATCH');
    chunk.copy(bytes, offset);
  }
  if (hash(bytes) !== digest) fail(409, 'ASSET_DIGEST_MISMATCH');
  return bytes;
}

async function abandon(store, request, claims, input, receiptKey, fingerprint, key) {
  const result = await store.transaction(async state => {
    bindWriteExpiry(store, claims);
    const prior = state.receipts[receiptKey];
    if (prior && prior.hash !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
    if (prior?.abandoned) return prior.result;
    const id = request.resourceId;
    const document = Object.hasOwn(state.documents, id) && state.documents[id];
    if (document) {
      const revisions = state.versions[id];
      if (!prior || prior.result.resourceId !== id || document.revision !== '1'
          || revisions?.length !== 1 || revisions[0].operation !== 'import_package') fail(409, 'ALREADY_EXISTS');
      for (const asset of document.assets) {
        if (state.assets[asset.id]?.deckId === id) delete state.assets[asset.id];
      }
      delete state.documents[id];
      delete state.versions[id];
    }
    if (state.sourcePackageStages) delete state.sourcePackageStages[key];
    const result = { resourceId: id, packageSha256: input.packageSha256, abandoned: true };
    state.receipts[receiptKey] = { hash: fingerprint, result, abandoned: true };
    return result;
  });
  await rm(stageDirectory(store, key), { recursive: true, force: true }).catch(() => {});
  return result;
}

async function restore(store, request, claims, input) {
  requireActions(claims, ['create']);
  const idempotencyKey = parse(idSchema, request.idempotencyKey, 'IDEMPOTENCY_REQUIRED');
  const key = stageKey(request, input);
  const receiptKey = hash(['source-package-import', request.teamId, idempotencyKey]);
  const fingerprint = hash([request.fileId, request.resourceId, input.packageSha256]);
  if (input.abort) return abandon(store, request, claims, input, receiptKey, fingerprint, key);
  const manifest = decodeManifest(input);
  if (manifest.notesIncluded) requireActions(claims, ['notes']);
  if (!manifest.notesIncluded && manifest.assets.some(asset => asset.notesSensitive)) fail(403, 'NOTES_REQUIRED');
  const result = await store.transaction(async state => {
    bindWriteExpiry(store, claims);
    const prior = state.receipts[receiptKey];
    if (prior) {
      if (prior.hash !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT');
      if (prior.abandoned) fail(409, 'PACKAGE_ABANDONED');
      return prior.result;
    }
    if (Object.hasOwn(state.documents, request.resourceId)) fail(409, 'ALREADY_EXISTS');
    await pruneStages(store, state, store.now());

    const { deck, template, assets } = manifest;
    const parameters = { title: deck.title, templateId: template.templateId, templateVars: deck.templateVars };
    const source = await Native.scaffoldNative({ ...parameters, deckId: manifest.source.resourceId }).catch(() => fail(409, 'TEMPLATE_MISMATCH'));
    if (canonical(source.templateIdentity) !== canonical(template)) fail(409, 'TEMPLATE_MISMATCH');
    const scaffold = await Native.scaffoldNative({ ...parameters, deckId: request.resourceId });
    for (const [digest, length] of packageAssetLengths(assets)) {
      const staged = state.sourcePackageStages?.[key]?.assets[digest];
      if (staged?.length !== length || !staged.verified) fail(409, 'PACKAGE_PART_MISSING');
      const bytes = await assembleAsset(store, key, digest, length);
      for (const asset of assets) if (asset.sha256 === digest) validateMime(bytes, asset.mimeType);
      await store.putBlob(bytes);
    }
    const ids = new Map(assets.map(asset => [asset.assetId, 'asset-' + hash(canonical([request.resourceId, asset.assetId]))]));
    const restored = structuredClone(deck);
    assetReferences(restored, assets, ids);
    const attached = assets.map(({ assetId, ...asset }) => ({ id: ids.get(assetId), ...asset }));
    const timestamp = new Date(store.now()).toISOString();
    const document = {
      ...scaffold, schema: 'lattice.business.native.v1', schemaVersion: 2,
      deckId: request.resourceId, title: deck.title, language: deck.language, revision: '1',
      content: restored.content, notes: deck.notes ?? {}, assets: attached,
      ...(deck.timeline === undefined ? {} : { timeline: deck.timeline }),
      ...(deck.paletteId === undefined ? {} : { paletteId: deck.paletteId }),
      manifest: { ...scaffold.manifest, ...deck.manifestOverrides, publication: { audience: 'private' } },
      locked: manifest.sourceState.locked, archived: false, createdAt: timestamp, updatedAt: timestamp,
    };
    await Native.validateNative(document);
    const projection = await Native.projectNative(document, { includeNotes: manifest.notesIncluded });
    if (document.locked) {
      document.contentLock = createContentLockRecord(document.content, projection.manifest, document.notes,
        projection.slideDefinitions.map(slide => slide.html), { deckId: document.deckId, reason: 'Imported locked source' });
      document.lockFingerprint = document.contentLock.fingerprint.compositeHash;
    }
    validateLiveClaim(store, claims);
    for (const asset of attached) state.assets[asset.id] = { ...asset, deckId: document.deckId, blob: asset.sha256, staged: false };
    state.documents[document.deckId] = document;
    state.versions[document.deckId] = [{ revision: '1', document, createdAt: timestamp, operation: 'import_package' }];
    const result = { resourceId: document.deckId, revision: '1', title: document.title,
      sourceRevision: manifest.source.revision, packageSha256: input.packageSha256 };
    state.receipts[receiptKey] = { hash: fingerprint, result };
    if (state.sourcePackageStages) delete state.sourcePackageStages[key];
    return result;
  });
  await rm(stageDirectory(store, key), { recursive: true, force: true }).catch(() => {});
  return result;
}

export async function runSourcePackageOperation(business, request, claims) {
  const store = business.stores.get(request.teamId);
  if (!store || !request.fileId || !request.resourceId) fail(403, 'FORBIDDEN');
  await business.ready;
  const input = parse(transferInputs[request.name], request.input);
  const handlers = {
    slides_freeze_package: freeze, slides_read_package_part: readPart,
    slides_stage_package_part: stagePart, slides_restore_package: restore,
  };
  return handlers[request.name](store, request, claims, input);
}
