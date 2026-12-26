import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  idSchema, revisionSchema, inputs, OPERATIONS, NO_RESOURCE,
  DOCUMENT_WRITES, SNAPSHOT_OPERATIONS, KEYED_OPERATIONS, TOOL_DESCRIPTIONS,
} from './schema.mjs';
import { fail, hash } from './store.mjs';
import { isSourcePackageOperation, runSourcePackageOperation, sourcePackageVersion } from './source-package.mjs';
import { stageImageMaxBytes, stageImageMimeTypes } from './schema-definition.mjs';

export const invokePath = '/api/bitos/invoke';
const operations = {
  get_capabilities: { description: 'Discover the native Lattice templates, layouts, palettes, components and slide limits.' },
  get_template: {},
  create_deck: {},
  read_deck: { description: 'Read one BitOS document, optionally at a specific revision or for selected slides. Speaker notes require notes permission.' },
  get_slot_guidance: {},
  stage_image: {
    description: 'Stage a PNG, JPEG or WebP image of up to 512 KiB from standard base64. Use the returned stagedAssetId with attach_asset and an image node in slides_apply_edits.',
    requiredActions: ['read'],
  },
  apply_edits: { requiredActions: ['read'] },
  preview: { description: 'Queue native PNG previews of a specific current revision. Poll slides_get_job for the BitOS page links or retrieve PNGs with slides_get_artifact.', requiredActions: ['read'] },
  export: { description: 'Queue a native PDF or PPTX export of a specific current revision. Poll slides_get_job for the download artifact.', requiredActions: ['read'] },
  get_preview_reference: {
    description: 'Read your latest successful preview of the current document revision, with its slide ID and BitOS page link.',
    requiredActions: ['read'],
  },
  get_job: { description: 'Read the status and artifacts of a render job for this file.' },
  get_artifact: { description: 'Read metadata, inline bytes, or a bounded byte range of an artifact or attached asset for this file.' },
};

const tools = new Map(Object.entries(operations).map(([operation, definition]) => {
  const name = `slides_${operation}`;
  const resource = NO_RESOURCE.has(operation) ? 'none' : operation === 'create_deck' ? 'create' : 'file';
  const keyed = KEYED_OPERATIONS.has(operation);
  const revision = operation !== 'create_deck' && (DOCUMENT_WRITES.has(operation) || SNAPSHOT_OPERATIONS.has(operation));
  const input = operation === 'export' ? inputs.export.extend({ format: z.enum(['pdf', 'pptx']) }) : inputs[operation];
  const argumentFields = {
    ...(resource === 'file' ? { fileId: idSchema } : {}),
    ...(revision ? { expectedRevision: revisionSchema } : {}),
    ...(keyed ? { idempotencyKey: idSchema } : {}),
  };
  // describe the fields of a refined object from its inner schema. Storage still
  // applies the full native refinements to the batch before committing.
  const schema = z.object({ ...argumentFields, ...(input.shape ?? input.innerType().shape) }).strict();
  const inputSchema = zodToJsonSchema(schema, { target: 'jsonSchema7' });
  const descriptor = {
    name, resource, action: OPERATIONS[operation], inputSchema,
    description: definition.description ?? TOOL_DESCRIPTIONS[operation],
    requiredActions: definition.requiredActions ?? [],
    readOnly: !keyed,
  };
  return [name, { operation, descriptor }];
}));

export const bitosCatalog = { schemaVersion: 1, appId: 'lattice', sourcePackage: sourcePackageVersion, tools: [...tools.values()].map(tool => tool.descriptor) };

const optionalId = idSchema.optional();
const binding = {
  teamId: idSchema,
  fileId: optionalId,
  resourceId: optionalId,
};
const envelope = z.object({
  ...binding,
  name: z.string(),
  expectedRevision: z.unknown().optional(),
  idempotencyKey: z.unknown().optional(),
  input: z.unknown(),
}).strict();
const action = z.enum(['read', 'create', 'update', 'notes', 'render', 'export']);
const assertionSchema = z.object({
  ...binding,
  v: z.literal(1),
  appId: z.literal('lattice'),
  method: z.literal('POST'),
  path: z.literal(invokePath),
  userId: idSchema,
  clientId: idSchema,
  requestId: idSchema,
  name: z.string(),
  actions: z.array(action).min(1).max(6),
  expiresAt: z.number().int().safe(),
  authorizationExpiresAt: z.number().int().safe().optional(),
  bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function verifyAssertion(raw, header, key, now) {
  const invalid = () => fail(401, 'INVALID_ASSERTION');
  if (typeof header !== 'string' || header.length > 8192) invalid();
  const parts = header.split('.');
  if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) invalid();
  const [payload, signature] = parts;
  const expected = createHmac('sha256', key).update(payload).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) invalid();
  let decoded;
  try { decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { invalid(); }
  const parsed = assertionSchema.safeParse(decoded);
  if (!parsed.success) invalid();
  const claims = parsed.data;
  if (claims.bodyHash !== hash(raw) || claims.expiresAt <= now || claims.expiresAt > now + 30000 ||
      new Set(claims.actions).size !== claims.actions.length) invalid();
  const jobExpiry = claims.authorizationExpiresAt;
  if (jobExpiry !== undefined && (jobExpiry < claims.expiresAt || jobExpiry > now + 15 * 60000)) invalid();
  return claims;
}

function checkActions({ operation, descriptor }, input, actions) {
  const required = [descriptor.action, ...descriptor.requiredActions];
  const allowed = new Set(required);
  if (['apply_edits', 'export', 'read_deck', 'get_job', 'get_artifact'].includes(operation)) allowed.add('notes');
  if (['get_job', 'get_artifact'].includes(operation)) {
    allowed.add('render');
    allowed.add('export');
  }
  if ((['export', 'read_deck'].includes(operation) && input.includeNotes === true) ||
      (operation === 'apply_edits' && Array.isArray(input.operations) && input.operations.some(edit =>
        edit?.kind === 'set_notes' || edit?.kind === 'reset_template' || edit?.kind === 'add_slide' && edit.slide?.notes
      ))) required.push('notes');
  if (required.some(item => !actions.includes(item)) || actions.some(item => !allowed.has(item))) fail(403, 'FORBIDDEN');
}

export async function invokeBitOS(business, raw, header) {
  const claims = verifyAssertion(raw, header, business.key, business.now());
  let decoded;
  try { decoded = JSON.parse(raw.toString('utf8')); }
  catch { fail(400, 'INVALID_REQUEST'); }
  const parsed = envelope.safeParse(decoded);
  if (!parsed.success) fail(400, 'INVALID_REQUEST');
  const { name, teamId, fileId, resourceId, input, expectedRevision, idempotencyKey } = parsed.data;
  if (claims.name !== name || claims.teamId !== teamId || claims.fileId !== fileId || claims.resourceId !== resourceId) fail(403, 'FORBIDDEN');
  if (isSourcePackageOperation(name)) return runSourcePackageOperation(business, parsed.data, claims);
  const tool = tools.get(name);
  if (!tool) fail(403, 'FORBIDDEN');
  if (tool.descriptor.resource === 'none' ? fileId || resourceId : !fileId || !resourceId) fail(400, 'INVALID_RESOURCE');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'INVALID_INPUT');
  checkActions(tool, input, claims.actions);
  if (tool.operation === 'export' && !['pdf', 'pptx'].includes(input.format)) fail(400, 'INVALID_INPUT');

  const result = await business.invokeAuthorized({
    operation: tool.operation, spaceId: teamId, resourceId, input, expectedRevision, idempotencyKey,
  }, {
    action: tool.descriptor.action, actionsGranted: claims.actions,
    spaceId: teamId, resources: resourceId ? [resourceId] : [], bitosFileId: fileId,
    userId: claims.userId, clientId: claims.clientId, requestId: claims.requestId,
    grantId: hash([teamId, fileId ?? null, claims.userId, claims.clientId]),
    expiresAt: claims.expiresAt, authorizationExpiresAt: claims.authorizationExpiresAt,
  });
  const previewPath = slideId => `/doc/${encodeURIComponent(fileId)}?latticeSlide=${encodeURIComponent(slideId)}`;
  if (tool.operation === 'get_job' && result.kind === 'preview' && result.status === 'succeeded') {
    result.artifacts = (result.artifacts ?? []).map(artifact => {
      const slideId = artifact.slideId ?? artifact.fileName?.match(/^([a-z0-9][a-z0-9-]{0,79})\.png$/)?.[1];
      return slideId ? { ...artifact, slideId, previewPath: previewPath(slideId) } : artifact;
    });
    if (result.artifacts[0]?.previewPath) result.previewPath = result.artifacts[0].previewPath;
  }
  if (tool.operation === 'get_preview_reference' && result.preview) {
    result.preview.previewPath = previewPath(result.preview.slideId);
  }
  if (tool.operation === 'get_artifact') delete result.artifact.downloadUrl;
  if (tool.operation === 'get_capabilities') {
    return {
      schemaVersion: result.schemaVersion,
      documentSchema: result.documentSchema,
      native: result.native,
      limits: result.limits,
      imageStaging: { maxBytes: stageImageMaxBytes, mimeTypes: stageImageMimeTypes },
      exportFormats: result.exportFormats.filter(format => ['pdf', 'pptx'].includes(format)),
    };
  }
  return result;
}
