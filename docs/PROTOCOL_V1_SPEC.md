# GrowAImaster Website Publishing Protocol v1 (`2026-01`)

Primary base path: `/api/growaimaster/v1` (legacy `/api/growwithai/v1` supported transparently)

## 1. Request Authentication & Integrity Headers

Every request sent by GrowAImaster includes:

- `X-GWA-Site-ID`: Public website site identifier issued by GrowAImaster (`gwa_site_...`).
- `X-GWA-Key-ID`: Active signing key identifier (`gwa_key_...`). Supports dual-key rotation grace overlap via `secondaryKeyId`.
- `X-GWA-Timestamp`: Unix epoch seconds (`300s` maximum allowed skew).
- `X-GWA-Nonce`: Cryptographically random per-request nonce persisted for replay rejection (`HTTP 401` / `409`).
- `X-GWA-Content-SHA256`: Lowercase hex SHA-256 of the exact raw request body bytes (empty string `""` SHA-256 for `GET`/`HEAD`).
- `X-GWA-Signature`: `v1=<lowercase-hex-hmac-sha256>`.
- `Idempotency-Key`: Required for mutating requests (`POST`, `PATCH`, `PUT`).

### Canonical String Format

Lines separated strictly by `\n` (LF):

```text
METHOD
PATH_AND_QUERY
TIMESTAMP
NONCE
CONTENT_SHA256
IDEMPOTENCY_KEY
```

Signature verification uses constant-time digest comparison across TypeScript (`crypto.timingSafeEqual`), PHP (`hash_equals`), and Python (`hmac.compare_digest`). See [protocol-v1-vectors.json](../packages/website-connector-protocol/vectors/protocol-v1-vectors.json) for shared verification vectors.

## 2. Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/growaimaster/v1/health` | Returns connector version, `protocolVersion: "1.0"`, DB connectivity, authentication readiness, and capabilities. |
| `GET` | `/api/growaimaster/v1/capabilities` | Returns explicit adapter capabilities (`createArticle`, `updateArticle`, `nativeSchemaDiscovery`, etc.). |
| `GET` | `/api/growaimaster/v1/schema` | Introspects customer DB tables/models for Native DB Mode discovery. |
| `POST` | `/api/growaimaster/v1/mapping/validate` | Validates field mapping against `NOT NULL` columns and constraints. |
| `POST` | `/api/growaimaster/v1/articles` | Idempotent publish or draft creation (`200`/`201` or async `202` + `operationId`). |
| `POST` | `/api/growaimaster/v1/test-draft` | Non-public verification draft check (`isTestArticle: true`). |
| `GET` | `/api/growaimaster/v1/articles/:externalArticleId` | Lookup article status and canonical `publishedUrl`. |
| `PATCH` / `PUT` | `/api/growaimaster/v1/articles/:externalArticleId` | Updates an existing article in-place without duplicating records. |
| `DELETE` | `/api/growaimaster/v1/articles/:externalArticleId` | Deletes/unpublishes a connected article cleanly. |
| `GET` | `/api/growaimaster/v1/operations/:operationId` | Polls async `202 Accepted` article creation operations. |

## 3. Mandatory Security Invariants

1. **HTTPS Enforcement in Production:** Reject unencrypted HTTP unless running local development/loopback tests (`requireHttps: false`).
2. **HTML Sanitization:** Strip active script elements (`<script>`, `<iframe>`, `on*` event attributes, `javascript:` URLs) before persistence.
3. **SSRF Media Guard:** Featured image URLs must use public HTTP(S) destinations resolving strictly to public IP ranges and validated via image magic bytes.
4. **Secret Isolation:** Signing secrets (`GROWAIMASTER_SIGNING_SECRET` / legacy `GROWWITHAI_SIGNING_SECRET`) must reside strictly in server environment variables and never appear in frontend code, URLs, or logs.
