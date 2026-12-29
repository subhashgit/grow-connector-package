# Security Policy

## Reporting a Vulnerability

Please report security issues privately to **security@growaimaster.com** rather than opening public GitHub issues.

## Security Architecture Highlights

- **Protocol v1 Signed Requests:** Every inbound write and schema-discovery request requires `X-GWA-Site-ID`, `X-GWA-Key-ID`, `X-GWA-Timestamp`, `X-GWA-Nonce`, `X-GWA-Content-SHA256`, and `X-GWA-Signature` (`v1=<hex>`) verified with constant-time comparison (`hmac.compare_digest`).
- **Replay & Clock-Skew Defense:** Timestamps outside the `300s` window and reused nonces (`409 NONCE_REPLAYED`) are rejected automatically using persistent storage in production.
- **Key Rotation:** Primary + secondary time-bounded rotating keys plus explicit revocation lists (`GROWAIMASTER_REVOKED_KEY_IDS`) are supported without downtime.
- **Zero Secret Leakage:** Signing secrets are never emitted by `doctor_report()`, HTTP responses, exceptions, or structured logger helpers (`sanitize_log_context()`).
- **SSRF & XSS Hardening:** Featured image downloads and live URL verifications block loopback/private/metadata IP ranges and validate raster formats cleanly; incoming article HTML is sanitized prior to persistence.
- **No Raw DB Credentials Exposed:** GrowAImaster only receives table/column metadata schemas — database passwords and DSNs never leave your server.
