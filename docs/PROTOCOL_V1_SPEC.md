# GrowWithAI Website Publishing Protocol v1 (`2026-01`)

Base path: `/api/growwithai/v1`

## 1. Request Authentication & Integrity Headers

Every request sent by GrowWithAI includes:

- `X-GWA-Site-ID`: Public website site identifier issued by GrowWithAI (`gwa_site_...`).
- `X-GWA-Key-ID`: Active signing key identifier (`gwa_key_...`). Supports dual-key rotation grace overlap via `secondaryKeyId`.
- `X-GWA-Timestamp`: Unix epoch seconds (`300s` maximum allowed skew).
- `X-GWA-Nonce`: Cryptographically random per-request nonce persisted for replay rejection (`HTTP 401` / `409`).
- `X-GWA-Content-SHA256`: Lowercase hex SHA-256 of the exact raw request body bytes (empty string `""` SHA-256 for `GET`/`HEAD`).
- `X-GWA-Signature`: `v1=<lowercase-hex-hmac-sha256>`.
- `Idempotency-Key`: Required for mutating requests (`POST`, `PATCH`).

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
| `GET` | `/api/growwithai/v1/health` | Returns connector version, `protocolVersion: "1.0"`, DB connectivity, authentication readiness, and capabilities. |
| `GET` | `/api/growwithai/v1/capabilities` | Returns explicit adapter capabilities (`createArticle`, `updateArticle`, `drafts`, `publish`, `featuredImageUpload`, `seoMetadata`, `statusLookup`, `asyncProcessing`). |
| `POST` | `/api/growwithai/v1/articles` | Idempotent publish or draft creation. Supports optional synchronous completion (`200`/`201`) or asynchronous processing (`202` + `operationId`). |
| `POST` | `/api/growwithai/v1/test-draft` | Non-public verification draft check (`isTestArticle: true`). |
| `GET` | `/api/growwithai/v1/articles/:externalArticleId` | Lookup article status and canonical `publishedUrl` (also used for network timeout recovery). |
| `PATCH` | `/api/growwithai/v1/articles/:externalArticleId` | Updates an existing article in-place without duplicating records. |
| `GET` | `/api/growwithai/v1/operations/:operationId` | Polls async `202 Accepted` article creation operations. |

## 3. Mandatory Security Invariants

1. **HTTPS Enforcement in Production:** Reject unencrypted HTTP unless running local development/loopback tests (`requireHttps: false`).
2. **HTML Sanitization:** Strip active script elements (`<script>`, `<iframe>`, `on*` event attributes, `javascript:` URLs) before persistence.
3. **SSRF Media Guard:** Featured image URLs must use public HTTP(S) destinations resolving strictly to public IP ranges and validated via image magic bytes.
4. **Secret Isolation:** Signing secrets (`GROWWITHAI_SIGNING_SECRET`) must reside strictly in server environment variables and never appear in frontend code, URLs, or logs.
