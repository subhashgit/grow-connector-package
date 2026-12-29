# `@growaimaster/website-connector-protocol`

Canonical Zod schemas, constants, semver compatibility checks, and cross-language HMAC-SHA256 test vectors for **GrowAImaster Website Publishing Protocol v1** (`/api/growaimaster/v1` and legacy `/api/growwithai/v1`).

> Migrating from `@growwithai/website-connector-protocol`? All Protocol v1 (`1.0`) headers (`X-GWA-*`), schema (`2026-01`), and `/api/growwithai/v1` compatibility paths remain 100% supported.

## Canonical Signature String (`HMAC-SHA256`)

```text
METHOD
PATH
TIMESTAMP
NONCE
CONTENT_SHA256
IDEMPOTENCY_KEY
```

Signature header: `X-GWA-Signature: v1=<lowercase-hex-digest>`
