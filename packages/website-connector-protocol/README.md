# `@growwithai/website-connector-protocol`

Canonical Zod schemas, constants, semver compatibility checks, and cross-language HMAC-SHA256 test vectors for **GrowWithAI Website Publishing Protocol v1** (`/api/growwithai/v1`).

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
