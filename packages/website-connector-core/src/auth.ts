import crypto from "node:crypto";
import {
  buildCanonicalSigningString,
  GWA_HEADERS,
  GWA_MAX_REQUEST_BODY_BYTES,
  GWA_MAX_TIMESTAMP_SKEW_SECONDS,
  GWA_NONCE_TTL_SECONDS,
} from "@growaimaster/website-connector-protocol";
import type { ConnectorKeyConfig, NonceStore, RateLimiter } from "./types.js";

export class ConnectorAuthError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode = 401) {
    super(message);
    this.name = "ConnectorAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function normalizeHeaderMap(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === "string") {
      out[k.toLowerCase()] = val;
    }
  }
  return out;
}

export function computeContentSha256Hex(rawBody: string | Buffer): string {
  const buf = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signGwaRequest(params: {
  method: string;
  path: string;
  siteId: string;
  keyId: string;
  signingSecret: string;
  rawBody?: string | Buffer;
  idempotencyKey?: string;
  timestampSec?: number;
  nonce?: string;
}): {
  timestampSec: number;
  nonce: string;
  contentSha256: string;
  signature: string;
  headers: Record<string, string>;
} {
  const timestampSec = params.timestampSec ?? Math.floor(Date.now() / 1000);
  const nonce = params.nonce ?? crypto.randomBytes(16).toString("hex");
  const bodyBuf =
    params.rawBody === undefined
      ? Buffer.alloc(0)
      : typeof params.rawBody === "string"
        ? Buffer.from(params.rawBody, "utf8")
        : params.rawBody;
  const contentSha256 = computeContentSha256Hex(bodyBuf);
  const canonical = buildCanonicalSigningString({
    method: params.method,
    path: params.path,
    timestamp: timestampSec,
    nonce,
    contentSha256,
    idempotencyKey: params.idempotencyKey || "",
  });
  const hex = crypto
    .createHmac("sha256", params.signingSecret)
    .update(canonical, "utf8")
    .digest("hex")
    .toLowerCase();
  const signature = `v1=${hex}`;

  const headers: Record<string, string> = {
    "X-GWA-Site-ID": params.siteId,
    "X-GWA-Key-ID": params.keyId,
    "X-GWA-Timestamp": String(timestampSec),
    "X-GWA-Nonce": nonce,
    "X-GWA-Content-SHA256": contentSha256,
    "X-GWA-Signature": signature,
  };
  if (params.idempotencyKey) {
    headers["Idempotency-Key"] = params.idempotencyKey;
  }

  return { timestampSec, nonce, contentSha256, signature, headers };
}

export class InMemoryNonceStore implements NonceStore {
  public readonly isEphemeral = true;
  private readonly seen = new Map<string, number>();

  async reserveNonce(params: { siteId: string; nonce: string; ttlSeconds: number }): Promise<boolean> {
    const now = Date.now();
    for (const [k, exp] of this.seen.entries()) {
      if (exp <= now) this.seen.delete(k);
    }
    const compound = `${params.siteId}:${params.nonce}`;
    const existing = this.seen.get(compound);
    if (existing && existing > now) {
      return false;
    }
    this.seen.set(compound, now + params.ttlSeconds * 1000);
    return true;
  }
}

export class InMemorySlidingRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests = 120,
    private readonly windowSeconds = 60
  ) {}

  async checkLimit(siteId: string, key: string): Promise<{ allowed: boolean; retryAfterSec?: number }> {
    const now = Date.now();
    const cutoff = now - this.windowSeconds * 1000;
    const bucketKey = `${siteId}:${key}`;
    const recent = (this.hits.get(bucketKey) || []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] ?? now;
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowSeconds * 1000 - now) / 1000)),
      };
    }
    recent.push(now);
    this.hits.set(bucketKey, recent);
    return { allowed: true };
  }
}

function selectVerificationSecret(
  credentials: ConnectorKeyConfig,
  headerKeyId: string,
  nowSec: number
): string {
  if (credentials.revokedKeyIds?.includes(headerKeyId)) {
    throw new ConnectorAuthError("KEY_REVOKED", `Key "${headerKeyId}" has been revoked.`, 401);
  }
  if (headerKeyId === credentials.keyId && credentials.signingSecret) {
    return credentials.signingSecret;
  }
  if (
    credentials.secondaryKeyId &&
    headerKeyId === credentials.secondaryKeyId &&
    credentials.secondarySigningSecret
  ) {
    if (credentials.secondaryExpiresAt) {
      const expMs =
        credentials.secondaryExpiresAt instanceof Date
          ? credentials.secondaryExpiresAt.getTime()
          : Date.parse(credentials.secondaryExpiresAt);
      if (Number.isNaN(expMs) || expMs <= nowSec * 1000) {
        throw new ConnectorAuthError(
          "ROTATED_KEY_EXPIRED",
          `Rotated key grace period has expired for "${headerKeyId}".`,
          401
        );
      }
    }
    return credentials.secondarySigningSecret;
  }
  throw new ConnectorAuthError("UNKNOWN_KEY_ID", `Unrecognized key identifier "${headerKeyId}".`, 401);
}

export async function verifyGwaRequest(params: {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string | Buffer;
  protocol?: string;
  credentials: ConnectorKeyConfig;
  nonceStore?: NonceStore;
  rateLimiter?: RateLimiter;
  requireHttps?: boolean;
  allowEphemeralNonceStore?: boolean;
  nowSec?: number;
  maxSkewSeconds?: number;
  maxBodyBytes?: number;
}): Promise<{
  authMode: "hmac_v1" | "bearer";
  siteId: string;
  keyId: string;
  nonce: string;
  idempotencyKey: string;
}> {
  const hdrs = normalizeHeaderMap(params.headers);
  const bodyBuf =
    typeof params.rawBody === "string"
      ? Buffer.from(params.rawBody, "utf8")
      : params.rawBody;

  const maxBytes = params.maxBodyBytes ?? GWA_MAX_REQUEST_BODY_BYTES;
  if (bodyBuf.byteLength > maxBytes) {
    throw new ConnectorAuthError(
      "PAYLOAD_TOO_LARGE",
      `Request body (${bodyBuf.byteLength} bytes) exceeds limit (${maxBytes} bytes).`,
      413
    );
  }

  if (!params.nonceStore) {
    throw new ConnectorAuthError(
      "NONCE_STORE_NOT_CONFIGURED",
      "A NonceStore is required to validate signed requests.",
      500
    );
  }
  const isEphemeralStore = Boolean((params.nonceStore as { isEphemeral?: boolean }).isEphemeral);
  if (
    process.env.NODE_ENV === "production" &&
    isEphemeralStore &&
    !params.allowEphemeralNonceStore
  ) {
    throw new ConnectorAuthError(
      "NONCE_STORE_NOT_PERSISTENT",
      "In-memory replay nonce store is disallowed in production; configure a persistent DB/Redis NonceStore.",
      500
    );
  }

  // Enforce HTTPS unless explicitly disabled (e.g., localhost staging tests)
  if (params.requireHttps !== false) {
    const forwardedProto = (hdrs["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const proto = (forwardedProto || params.protocol || "").replace(/:$/, "").toLowerCase();
    if (proto && proto !== "https") {
      throw new ConnectorAuthError("HTTPS_REQUIRED", "GrowAImaster Connector requires HTTPS in production.", 403);
    }
  }

  if (params.rateLimiter) {
    const rate = await params.rateLimiter.checkLimit(params.credentials.siteId, "gwa_api");
    if (!rate.allowed) {
      throw new ConnectorAuthError(
        "RATE_LIMITED",
        `Connector rate limit exceeded. Retry in ${rate.retryAfterSec ?? 60}s.`,
        429
      );
    }
  }

  // If credentials are completely missing on the customer server, fail explicitly with HTTP 503
  // (never reveal partial env values) so GrowAImaster can distinguish missing credentials from bad keys.
  const hasHmacServerCreds = Boolean(
    params.credentials.siteId?.trim() &&
      params.credentials.keyId?.trim() &&
      params.credentials.signingSecret?.trim()
  );
  const hasBearerServerCred = Boolean(
    params.credentials.siteId?.trim() && params.credentials.bearerToken?.trim()
  );
  if (!hasHmacServerCreds && !hasBearerServerCred) {
    throw new ConnectorAuthError(
      "CREDENTIALS_NOT_CONFIGURED",
      "GrowAImaster Connector route is active, but server environment variables (GROWAIMASTER_SITE_ID, GROWAIMASTER_KEY_ID, GROWAIMASTER_SIGNING_SECRET, or legacy GROWWITHAI_* variables) are not configured.",
      503
    );
  }

  // Support optional Bearer compatibility mode ONLY if explicitly configured and no X-GWA-Signature supplied
  const sigHeader = (hdrs[GWA_HEADERS.SIGNATURE] || "").trim();
  const authHeader = (hdrs["authorization"] || "").trim();
  if (!sigHeader && authHeader.startsWith("Bearer ") && params.credentials.bearerToken) {
    const token = authHeader.slice("Bearer ".length).trim();
    if (!constantTimeEqualStrings(token, params.credentials.bearerToken)) {
      throw new ConnectorAuthError("INVALID_BEARER_TOKEN", "Invalid Bearer authentication token.", 401);
    }
    const headerSite = (hdrs[GWA_HEADERS.SITE_ID] || "").trim();
    if (headerSite && !constantTimeEqualStrings(headerSite, params.credentials.siteId)) {
      throw new ConnectorAuthError("SITE_ID_MISMATCH", "Site ID does not match connector credentials.", 401);
    }
    return {
      authMode: "bearer",
      siteId: params.credentials.siteId,
      keyId: params.credentials.keyId,
      nonce: hdrs[GWA_HEADERS.NONCE] || "",
      idempotencyKey: (hdrs[GWA_HEADERS.IDEMPOTENCY_KEY] || "").trim(),
    };
  }

  const headerSiteId = (hdrs[GWA_HEADERS.SITE_ID] || "").trim();
  const headerKeyId = (hdrs[GWA_HEADERS.KEY_ID] || "").trim();
  const headerTsRaw = (hdrs[GWA_HEADERS.TIMESTAMP] || "").trim();
  const headerNonce = (hdrs[GWA_HEADERS.NONCE] || "").trim();
  const headerSha = (hdrs[GWA_HEADERS.CONTENT_SHA256] || "").trim().toLowerCase();
  const idempotencyKey = (hdrs[GWA_HEADERS.IDEMPOTENCY_KEY] || "").trim();

  if (!headerSiteId || !constantTimeEqualStrings(headerSiteId, params.credentials.siteId)) {
    throw new ConnectorAuthError("INVALID_SITE_ID", "Missing or invalid X-GWA-Site-ID header.", 401);
  }
  if (!headerKeyId) {
    throw new ConnectorAuthError("MISSING_KEY_ID", "Missing X-GWA-Key-ID header.", 401);
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(headerTsRaw)) {
    throw new ConnectorAuthError("INVALID_TIMESTAMP", "Missing or non-numeric X-GWA-Timestamp header.", 401);
  }
  const timestampSec = Number(headerTsRaw);
  const skew = params.maxSkewSeconds ?? GWA_MAX_TIMESTAMP_SKEW_SECONDS;
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > skew) {
    throw new ConnectorAuthError(
      "TIMESTAMP_EXPIRED",
      `Request timestamp outside allowed ±${skew}s window.`,
      401
    );
  }

  if (headerNonce.length < 8 || headerNonce.length > 160) {
    throw new ConnectorAuthError("INVALID_NONCE", "Missing or malformed X-GWA-Nonce header.", 401);
  }

  if (!/^[a-f0-9]{64}$/.test(headerSha)) {
    throw new ConnectorAuthError("INVALID_CONTENT_HASH", "Missing or malformed X-GWA-Content-SHA256 header.", 401);
  }
  const computedSha = computeContentSha256Hex(bodyBuf);
  if (!constantTimeEqualStrings(computedSha, headerSha)) {
    throw new ConnectorAuthError("BODY_HASH_MISMATCH", "X-GWA-Content-SHA256 does not match raw request body.", 401);
  }

  const providedHex = sigHeader.replace(/^v1=/i, "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHex)) {
    throw new ConnectorAuthError("MISSING_SIGNATURE", "Missing or malformed X-GWA-Signature header.", 401);
  }

  const secret = selectVerificationSecret(params.credentials, headerKeyId, nowSec);
  const canonical = buildCanonicalSigningString({
    method: params.method,
    path: params.path,
    timestamp: timestampSec,
    nonce: headerNonce,
    contentSha256: computedSha,
    idempotencyKey,
  });
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(canonical, "utf8")
    .digest("hex")
    .toLowerCase();

  if (!constantTimeEqualStrings(expectedHex, providedHex)) {
    throw new ConnectorAuthError("INVALID_SIGNATURE", "HMAC-SHA256 signature verification failed.", 401);
  }

  const fresh = await params.nonceStore.reserveNonce({
    siteId: headerSiteId,
    nonce: headerNonce,
    timestampSec,
    ttlSeconds: GWA_NONCE_TTL_SECONDS,
    nowSec,
  });
  if (!fresh) {
    throw new ConnectorAuthError("NONCE_REPLAYED", "Nonce has already been used.", 409);
  }

  return {
    authMode: "hmac_v1",
    siteId: headerSiteId,
    keyId: headerKeyId,
    nonce: headerNonce,
    idempotencyKey,
  };
}
