# Lattice × BitOS integration (v1)

BitOS owns the `.lattice` reference and binds its current `teamId` and `fileId` to one Lattice `resourceId`. Lattice owns source, assets, render jobs, and revision history. BitOS checks the enabled application, current team, file binding, and operation permissions before every call, including job and artifact reads. BitOS `/mcp` handles tool visibility, confirmation, and auditing.

## Universal app

Publish the Lattice launcher to the directory configured as BitOS's
`BITOS_WEB_APPS_DIR`.

```sh
npm run build:bitos-app
node publish.mjs /absolute/path/to/bitos-apps
```

After a team administrator installs Lattice, members can list and create
slides from the Lattice tab in 万能应用. Selecting a document opens the
editor in the BitOS document library. The launcher version lives in
`web/manifest.json`. Each published version has a fixed asset directory,
and the publisher updates the shared registry atomically.

## Launch and browser bridge

BitOS opens its normal document route **`/doc/<encoded BitOS fileId>`**. The host checks the current file and app, then embeds **`/apps/lattice/?fileId=<encoded BitOS fileId>`** in an iframe sandboxed with `allow-scripts allow-downloads`. BitOS proxies the runtime’s launch page and hashed `/apps/lattice/assets/*` files. Module assets need `Access-Control-Allow-Origin: *` because the sandbox uses an opaque origin.

For each request the editor opens a `MessageChannel` and posts `{type:"lattice:tool", id, name, arguments}` to its parent with one transferred port. The host accepts a request from the embedded opaque-origin iframe window with exactly one transferred port and calls its authenticated **`POST /api/files/lattice/<fileId>/editor`** endpoint with `{name, arguments}`. The host resolves `fileId` from the document open in BitOS. Editor tool arguments omit `fileId`. The host posts `{type:"lattice:result", id, status, body, actions?}` on that request’s transferred port and closes it. On a read, `actions` contains permission strings from `read,update,notes,render,export`. The editor checks the reply ID and closes its port on completion or timeout. The channel belongs to the document that initiated the request, including across iframe navigation. The BitOS bearer credential stays with the host. Every save, read, render, and artifact chunk goes through file authorization.

The document opens at its current revision in the native Portal. The toolbar’s Edit link opens `/apps/lattice/?fileId=…&edit=1` for an editable document. The editor saves with the current revision and a stable idempotency key, then offers a link back to the saved revision in the Portal. The Present menu opens `/apps/lattice/?fileId=…&present=1&revision=2` in the iframe. Preview and export use the displayed revision and the same authorization bridge.

## Private runtime

```sh
npm ci
npm run build:bitos
SLIDES_BUSINESS_KEY_FILE=/absolute/private/key \
SLIDES_BUSINESS_SPACES_FILE=/absolute/private/spaces.json \
npm run bitos -- --host 127.0.0.1 --port 4329
```

Use a dedicated 32-byte or longer binary HMAC key shared with BitOS. Both configuration files require mode `0600`. Spaces configuration is `{"version":1,"spaces":{"<BitOS teamId>":"/absolute/data/team.sqlite"}}`. Use canonical, writable directory paths for SQLite. On macOS, a temporary directory under `/private/tmp` can be used locally. `blobs` may map the same team IDs to absolute blob directories. `GET /health` reports readiness. Local PDF/PPTX and preview use the same native renderer as the rest of Lattice. Set `LATTICE_CHROMIUM` to an absolute Chromium or Chrome executable if the installed browser is outside the renderer’s standard search paths.

### Tool discovery

`GET /api/bitos/tools` returns `{ "schemaVersion": 1, "appId": "lattice", "tools": [...] }` from the private runtime. Each descriptor has `name`, `description`, `inputSchema` (JSON Schema for flat public MCP arguments), `action`, `resource` (`none`, `create`, or `file`), `requiredActions` (static additional actions), and `readOnly`. Use `readOnly` for BitOS confirmation policy. BitOS removes `fileId`, `expectedRevision`, and `idempotencyKey` from public arguments when building the private invocation. It copies the latter two into the envelope where present.

| Tool | Resource | Primary action | Additional authorization |
| --- | --- | --- | --- |
| `slides_get_capabilities` | `none` | `read` | App/team catalog access |
| `slides_get_template` | `none` | `read` | App/team catalog access |
| `slides_create_deck` | `create` | `create` | Team can create a `.lattice` file |
| `slides_read_deck` | `file` | `read` | `notes` for `includeNotes: true` |
| `slides_get_slot_guidance` | `file` | `read` | — |
| `slides_stage_image` | `file` | `update` | `read` |
| `slides_apply_edits` | `file` | `update` | `read`, plus `notes` for `set_notes`, `reset_template`, `add_slide` with notes, or removing a slide that has notes |
| `slides_preview` | `file` | `render` | `read` |
| `slides_export` | `file` | `export` | `read`, plus `notes` for `includeNotes: true` |
| `slides_get_job` | `file` | `read` | Current permissions for the original job |
| `slides_get_artifact` | `file` | `read` | Current permissions for the original job or asset |

For job/artifact reads BitOS can pass the currently allowed subset of `read`, `render`, `export`, `notes` for this file. The runtime checks the job or asset’s actual requirements. The initial export formats are `pdf` and `pptx`. Native template and slot descriptions come from the catalog tools.

### Change a slide layout through MCP

Use `slides_get_template` for the template's native page layouts and sample
slides. The Simple Light cover uses `title-slide` with `title` and `subtitle`.
Call `slides_get_slot_guidance` with `slideId` and `targetLayout` to read the
current revision and the fields that carry over, need removal, or need values.

Pass the returned `layoutEdit` in `slides_apply_edits` as a
`change_slide_layout` operation. Set `fields` to add or update target
fields. The revision and `dropFields` must match the guidance read. The
runtime preserves the slide's position, ID, stops, notes, and timeline.
Attached assets remain available to the deck. A stale revision or a
changed list of dropped fields rejects the edit batch.

The following operation changes a split layout whose only incompatible
fields are `leftNodes` and `rightNodes`.

```json
{
  "kind": "change_slide_layout",
  "slideId": "welcome",
  "layout": "title-slide",
  "fields": { "title": "55AA Security Lab", "subtitle": "入职培训" },
  "dropFields": ["leftNodes", "rightNodes"]
}
```

### Add an image through MCP

1. Read the current document revision and the guidance for the target slide.
2. Call `slides_stage_image` with `fileId`, `expectedRevision`, a stable
   `idempotencyKey`, `mimeType`, and standard Base64 `data`. Optional
   `rights` and `sourceLabel` record attribution. The input supports PNG,
   JPEG, and WebP, up to 512 KiB of decoded image bytes. The capability
   response reports the limit and formats under `imageStaging`.
3. In one `slides_apply_edits` call, add an `attach_asset` operation with
   the returned `stagedAssetId`, then write an `image` node that uses the
   same ID as its `assetId` in a suitable content slot. Include alt text.
   BitOS applies its existing confirmation policy to both write calls.
4. Read the saved revision, then preview it or retrieve the attached image
   with `slides_get_artifact`.

Staging leaves the document revision intact. Only the uploader can attach
the staged asset, only to the same document, within one hour. The runtime
cleans up expired temporary files and retains attached images. A revision
conflict on the edit requires reading the new current revision and
preparing a new edit. Use a fresh key if the image needs staging again
after expiry.

### Invocation and authorization

`POST /api/bitos/invoke` accepts JSON with this envelope. `teamId`, `fileId`, and `resourceId` come from BitOS. Catalog calls omit `fileId` and `resourceId`.

```json
{
  "name": "slides_apply_edits",
  "teamId": "team-1",
  "fileId": "file-1",
  "resourceId": "deck-1",
  "expectedRevision": "2",
  "idempotencyKey": "edit-1",
  "input": { "operations": [{ "kind": "set_metadata", "patch": { "title": "Quarterly review" } }] }
}
```

The `X-BitOS-Assertion` header is `<payload>.<signature>`. `payload` is base64url of UTF-8 JSON claims. `signature` is base64url of `HMAC-SHA256(key, ASCII payload)`. Hash the exact transmitted request bytes for `bodyHash` using SHA-256 lowercase hex.

```json
{
  "v": 1,
  "appId": "lattice",
  "teamId": "team-1",
  "fileId": "file-1",
  "resourceId": "deck-1",
  "userId": "user-1",
  "clientId": "bitos-web",
  "requestId": "a-new-request-id",
  "name": "slides_apply_edits",
  "actions": ["read", "update"],
  "expiresAt": 1796025610000,
  "method": "POST",
  "path": "/api/bitos/invoke",
  "bodyHash": "<sha256 lowercase hex>"
}
```

`expiresAt` is Unix milliseconds, after the current time and at most 30 seconds ahead. For preview/export include `authorizationExpiresAt` to let the already queued render finish. It must be at least `expiresAt` and at most 15 minutes ahead. Every poll and artifact retrieval uses a fresh assertion with current permissions. Omit `fileId` and `resourceId` in catalog claims as well. Identifiers match `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$`. New `resourceId`s use native slug IDs such as a lowercase UUID. `clientId` and the actor must be stable across retries. Neither browser nor public MCP callers supply the private binding or receive the assertion.

### Revisions, retry, and results

- For create, BitOS allocates and retains the same pair of `fileId` and `resourceId` for the idempotency key within the team and actor context. It publishes the reference after native creation succeeds. An uncertain result retries with the same binding, input, and key. Return the BitOS `fileId` to the public caller so it can open and use the document.
- Create requires `idempotencyKey`. Edits, preview, and export require both `expectedRevision` and `idempotencyKey`. Revisions are decimal strings. A replay of the same accepted request returns the original result and `replayed: true` where present. A reused key with different input or binding returns `409 IDEMPOTENCY_CONFLICT`. A stale save or new render request returns `409 REVISION_CONFLICT` with `currentRevision`; the existing versions are preserved. Read the current revision before preparing a new edit and use a new key for the new request.
- Reads return `{resourceId, revision, document, projection}` for native documents. Create/edit return `{resourceId, revision, slideIds, ...}`. Preview/export return `{resourceId, revision, jobId, status, ...}`. Poll `slides_get_job` with `{jobId}` on the same file. Completed jobs use `status: "succeeded"` and an `artifacts` list with `artifactId` values. `failed`, `cancelled`, and `interrupted` are terminal non-success states.
- `slides_get_artifact` takes `artifactId` (or `assetId` for a source asset) and `mode` (`metadata`, `inline`, `chunk`). Metadata includes `fileName`, `mimeType`, `byteLength`, and `sha256`. Inline includes `artifact.base64` for up to 4 MiB. Chunk mode takes optional `offset` and `length` of up to 1 MiB and returns `artifact.chunk` with `offset`, `byteLength`, `totalByteLength`, `base64`, and `eof`. Downloads use the authorized file binding.

Errors are JSON `{ "code": "..." }`. An authorized revision conflict can add `currentRevision`, and input validation can add `fieldErrors` (`path` and `code`). Typical statuses are `400` malformed request/input, `401 INVALID_ASSERTION`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409` conflict or document state, `413` size limit, `428` missing revision/key, `429 JOB_QUOTA`, and `503 RENDERER_UNAVAILABLE`. Render failures after acceptance are reported on the job. BitOS applies its own authorization and confirmation responses before forwarding.
