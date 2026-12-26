# Cellar Door Native MCP Reference

Cellar Door exposes a stateless Streamable HTTP Model Context Protocol (MCP)
endpoint at `POST /api/mcp` for AI assistants and programmatic clients.

## Authentication & Scopes

Authenticate with a Bearer API key created in **Settings → API & MCP Keys** with
**Enable native MCP assistant endpoint** checked (`mcpEnabled: true`):

```http
Authorization: Bearer cd_...
Content-Type: application/json
```

| Scope | Permitted tools |
| --- | --- |
| `read` | `cellar_capabilities`, `cellar_find_bottles`, `cellar_find_history`, `cellar_get_layout`, `cellar_find_space` |
| `inventory:write` | `cellar_store_bottle`, `cellar_update_bottle`, `cellar_set_bottle_image`, `cellar_move_bottle`, `cellar_consume_bottle`, `cellar_restore_bottle` |
| `layout:write` | `cellar_create_wall`, `cellar_update_wall`, `cellar_create_section`, `cellar_update_section`, `cellar_delete_storage` |

Read-only grants (`["read"]`) never expose write tools in `tools/list` and reject
direct write calls with `PERMISSION_DENIED`. Every operation is strictly scoped
to the authenticated key owner's cellar.

---

## Structured Bottle Details & Photos

`cellar_find_bottles` returns complete structured details for every matched
bottle (and also returns the matched object under `bottle` when called with
`bottleId`). `cellar_store_bottle` accepts these fields at intake, and
`cellar_update_bottle` patches them on one specific `bottleId` in place.

No built-in AI call, credit spend, or external enrichment service is triggered
when storing or updating client-supplied data.

### Field Reference

| Field | Accepted type | Limits & format | Example | Omission on `cellar_update_bottle` | Explicit clearing |
| --- | --- | --- | --- | --- | --- |
| `description` | `string \| null` | Max 20,000 chars. Published wine/flavour profile (not personal comments). | `"Silky dark cherry, cedar, and dried rose."` | Unchanged | `null` or `""` |
| `foodPairings` | `string \| null` | Max 20,000 chars. Recommended pairings text. | `"Roast lamb, aged Manchego, wild mushrooms"` | Unchanged | `null` or `""` |
| `alcohol` | `string \| null` | Max 500 chars. ABV text displayed in the spec grid. | `"13.5%"` | Unchanged | `null` or `""` |
| `imageUrl` | `string \| null` | Validated public `https://` (or `http://`) image URL, raster `data:image/...;base64,...`, or existing bottle image ref. Max 5 MiB raw; JPEG, PNG, WebP, GIF, AVIF only. | `"https://cdn.example.com/bottle.jpg"` | Unchanged | `null` or `""` |
| `imageDataUrl` | `string \| null` | Local photo as raster data URL (`data:image/<jpeg\|png\|webp\|gif\|avif>;base64,...`), max 5 MiB raw. Mutually exclusive with `imageUrl` and `imageBase64`. | `"data:image/jpeg;base64,/9j/4AAQ..."` | Unchanged | `null` or `""` |
| `imageBase64` (+ `imageMimeType`) | `string \| null` | Local photo as raw base64 raster bytes (no prefix), max 5 MiB raw; optional MIME hint (`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`). Mutually exclusive with `imageUrl` and `imageDataUrl`. | `"imageBase64": "/9j/4AAQ...", "imageMimeType": "image/jpeg"` | Unchanged | `null` or `""` |
| `aiRatings` | `object \| null` | Object with any subset of `rating_ws` (Wine Spectator), `rating_rp` (Robert Parker), `rating_jd` (Jeb Dunnuck), `rating_ag` (Antonio Galloni). Scores must be finite numbers in `50–100` (100-point critic scale; never substitute 0–5 `userRating`). Unknown keys rejected. | `{ "rating_ws": 95, "rating_rp": 96 }` | Unchanged | Single critic: `{ "rating_ws": null }` (preserves others). All critics: `aiRatings: null`. |
| `tastingNotes` | `string \| null` | Max 20,000 chars. Free-text personal tasting notes, kept separate from `notes`, `description`, and consumption history (`WineHistory.consumeNotes`). | `"Decanted 90m. Bright sour cherry, fine tannins."` | Unchanged (including legacy notes) | `null` or `""` (read back as `null`) |
| `purchaseDate` | `string \| null` | Date-only `YYYY-MM-DD` (calendar-validated, year `1900–2100`). Stored and returned verbatim with no timezone conversion. | `"2026-03-15"` | Unchanged | `null` or `""` |
| `drinkBy` | `string \| null` | Year-only `YYYY` or date-only `YYYY-MM-DD` (year `1900–2200`). Stored and returned verbatim; kept distinct from `drinkWindow` and `disposition`. | `"2032"` or `"2032-12-31"` | Unchanged | `null` or `""` |
| `barcode` | `string \| null` | Max 500 chars. Text string — leading zeroes are preserved verbatim. Numeric JSON values are rejected. | `"0012345678905"` | Unchanged | `null` or `""` |
| `tags` | `string[] \| null` | Max 50 non-empty trimmed strings, max 60 chars each. Exact duplicates are deduplicated in order. Passing an array **replaces** the bottle's tag list. | `["Cellar Favorite", "Gift"]` | Unchanged | `[]` or `null` |
| `notes` | `string \| null` | Max 20,000 chars. Personal bottle comments. Never automatically parsed or modified when updating other fields. | `"Gift from Anna — save for anniversary"` | Unchanged | `null` or `""` |
| `drinkWindow` | `string \| null` | `YYYY` or `YYYY-YYYY` (`start <= end`, year `1900–2200`). Distinct from `drinkBy`. | `"2026-2034"` | Unchanged | `null` or `""` |
| `disposition` | `string \| null` | `"D"`, `"H"`, or `"P"`. Distinct from `drinkBy`. | `"H"` | Unchanged | `null` or `""` |
| `price`, `retailPrice` | `number \| null` | Non-negative numbers (`>= 0`); `0` is distinct from `null` (unknown). Updated independently. | `45`, `60` | Unchanged | `null` |
| `updatedAt` | Read-only (`string \| null`) | ISO-8601 timestamp of the bottle's last update. Pass back as `expectedUpdatedAt` for optimistic locking. | `"2026-03-15T12:00:00.000Z"` | — | Read-only |
| `aiEnrichedAt` | Read-only (`string \| null`) | ISO-8601 status of the last completed built-in AI enrichment run, or `null`. Rejected as an input field and never silently set by manual MCP writes. | `null` | — | Read-only |

### Validation & Atomicity

All inputs are validated strictly before any database write:

- Unknown top-level parameters or unknown `aiRatings` keys are rejected (`INVALID_ARGUMENTS`).
- Malformed images (SVG, HTML, corrupted buffers, oversized payloads > 5 MiB, or private/loopback/SSRF URLs), malformed dates (e.g. `2026-02-30`, timestamps with time/offset in `purchaseDate`/`drinkBy`, ranges like `2026-2032` in `drinkBy`), out-of-range critic scores (`< 50` or `> 100`), numeric barcodes, blank/over-long tags, or over-long text fail atomically with **zero partial writes**.

---

## Bottle Photos: HTTPS URLs & Local Photos

Cellar Door stores bottle label photos as compressed raster data URLs (`<= 800px`
JPEG @ quality 80, or original bytes when already smaller and within 800px) so
the web app renders them cleanly offline and across sessions via
`/api/wine-image/:id`.

### 1. Validated HTTPS Product Image

Pass a public `https://` image URL in `imageUrl` on `cellar_store_bottle` or
`cellar_update_bottle`. The server:

1. Enforces SSRF protection (`assertPublicUrl`) on the initial URL and every
   redirect hop (max 3 redirects), blocking loopback, RFC1918, link-local,
   multicast, and reserved IPs.
2. Streams at most 5 MiB (`MAX_WINE_IMAGE_BYTES`).
3. Verifies magic bytes for JPEG, PNG, WebP, GIF, or AVIF (rejecting SVG, HTML,
   or spoofed `Content-Type` headers).
4. Decodes, auto-orients, downscales to `<= 800px`, and stores locally.

### 2. Local Photo Upload

To supply a photo from local disk or camera capture:

- **Via MCP (`cellar_store_bottle`, `cellar_update_bottle`, or `cellar_set_bottle_image`):**
  base64-encode the raster file (<= 5 MiB raw) and pass either:
  - `imageDataUrl: "data:image/jpeg;base64,<base64>"`, or
  - `imageBase64: "<base64>"` with optional `imageMimeType: "image/jpeg"`.
- **Via REST API (for larger binaries or non-JSON upload pipelines):**
  `PUT /api/v1/wines/:id/image` accepts `multipart/form-data` (field `file` or
  `image`), raw `image/*` binary body, or JSON (`imageUrl`, `imageDataUrl`,
  `imageBase64`). Requires `inventory:write` scope.

### 3. Readback Reference (No Large Payloads in Lists)

`cellar_find_bottles`, `cellar_store_bottle`, and `cellar_update_bottle` never
embed megabytes of inline base64 in responses. Instead they return:

- `hasImage`: `true` or `false`
- `imageUrl`: `"/api/v1/wines/<bottleId>/image?v=<fingerprint>"` when stored
  (or `""` when empty)

Fetch the image bytes with `GET /api/v1/wines/<bottleId>/image?v=<fingerprint>`
using a `read`-scoped Bearer token. Passing a bottle's own returned `imageUrl`
ref back in `cellar_update_bottle` is a clean no-op.

---

## Single-Bottle Isolation, Stale-State Guards & Idempotency

`cellar_update_bottle` ALWAYS patches **only** the addressed `bottleId`:

- Omitted fields remain unchanged (including `notes`, `userRating`, `price`,
  `retailPrice`, `tastingNotes`, and `aiEnrichedAt`).
- Never moves the bottle or alters its `orientation`.
- Never propagates changes to matching sibling copies of the same wine.
- Never creates a `WineHistory` event.
- Pass `expectedUpdatedAt` (from a prior read) and/or `expectedCurrentLocation`
  to reject stale edits atomically with `STALE_STATE`.
- Pass `idempotencyKey` so retries replay the original committed response
  without duplicating a bottle or appending text (reusing the same key with a
  different payload returns `IDEMPOTENCY_CONFLICT`).

---

## Examples

### Store a Bottle with Rich Metadata & Photo

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "cellar_store_bottle",
    "arguments": {
      "name": "Viña Tondonia Reserva",
      "winery": "López de Heredia",
      "vintage": 2012,
      "type": "red",
      "region": "Rioja",
      "country": "Spain",
      "grapeVariety": "Tempranillo",
      "alcohol": "13.0%",
      "description": "Traditional Rioja with dried cherry, leather, sweet spice, and bright acidity.",
      "foodPairings": "Roast lamb, aged Manchego, braised mushrooms",
      "aiRatings": { "rating_ws": 94, "rating_rp": 96 },
      "tastingNotes": "Bottle 1 opened with dinner: silky tannins, savoury finish.",
      "purchaseDate": "2026-02-14",
      "drinkBy": "2036",
      "drinkWindow": "2024-2036",
      "barcode": "00841068100123",
      "tags": ["Cellar Favorite", "Traditional Rioja"],
      "price": 52,
      "notes": "Bought at Madrid wine shop",
      "imageUrl": "https://cdn.example.com/tondonia-2012.jpg",
      "cabinetId": "sec_1",
      "row": 0,
      "col": 1,
      "idempotencyKey": "intake-tondonia-1"
    }
  }
}
```

### Correct One Critic Score Without Losing Others

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "cellar_update_bottle",
    "arguments": {
      "bottleId": "wine_123",
      "aiRatings": { "rating_rp": 97, "rating_jd": null },
      "expectedUpdatedAt": "2026-02-14T10:00:00.000Z",
      "idempotencyKey": "fix-rp-score-1"
    }
  }
}
```

`rating_ws` (and `rating_ag`, if set) remain untouched, `rating_rp` becomes `97`,
`rating_jd` is cleared, and `userRating` and `aiEnrichedAt` are unaffected.

### Synthetic Cleanup Example (Preserve Original Personal Notes)

Suppose a bottle previously had researched details pasted into `notes` alongside
the owner's personal comment (`"Bought at estate with Mom"`). Never auto-parse
or silently wipe `notes`. Instead, in **one guarded patch**, write the
structured fields AND explicitly restore the verified original `notes` text:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "cellar_update_bottle",
    "arguments": {
      "bottleId": "wine_456",
      "description": "Full-bodied Châteauneuf-du-Pape with blackberry, garrigue, and black pepper.",
      "foodPairings": "Braised short ribs, herb-crusted venison, aged Comté",
      "alcohol": "14.5%",
      "aiRatings": { "rating_ws": 95, "rating_rp": 96, "rating_jd": 97 },
      "drinkBy": "2038",
      "tags": ["Rhône", "Estate Visit"],
      "imageDataUrl": "data:image/jpeg;base64,/9j/4AAQ...",
      "notes": "Bought at estate with Mom",
      "expectedUpdatedAt": "2026-03-01T09:15:00.000Z",
      "expectedCurrentLocation": {
        "cabinetId": "sec_1",
        "row": 1,
        "col": 2,
        "depth": 0
      },
      "idempotencyKey": "cleanup-wine-456-v1"
    }
  }
}
```

Read back with `cellar_find_bottles({ bottleId: "wine_456" })` to confirm the
dedicated sections are populated and `notes` is preserved verbatim as
`"Bought at estate with Mom"`.
