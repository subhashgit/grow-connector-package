import { z } from "zod";

export const GWA_PROTOCOL_VERSION = "1.0" as const;
export const GWA_PAYLOAD_SCHEMA_VERSION = "2026-01" as const;
export const GWA_MIN_SUPPORTED_SDK_VERSION = "1.0.0" as const;
export const GWA_CURRENT_SDK_VERSION = "1.0.0" as const;
export const GWA_BASE_PATH = "/api/growwithai/v1" as const;

export const GWA_HEADERS = {
  SITE_ID: "x-gwa-site-id",
  KEY_ID: "x-gwa-key-id",
  TIMESTAMP: "x-gwa-timestamp",
  NONCE: "x-gwa-nonce",
  CONTENT_SHA256: "x-gwa-content-sha256",
  SIGNATURE: "x-gwa-signature",
  IDEMPOTENCY_KEY: "idempotency-key",
} as const;

export const GWA_MAX_TIMESTAMP_SKEW_SECONDS = 300;
export const GWA_NONCE_TTL_SECONDS = 600;
export const GWA_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
export const GWA_MAX_FEATURED_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

export const gwaCapabilitiesSchema = z.object({
  createArticle: z.boolean(),
  updateArticle: z.boolean(),
  drafts: z.boolean(),
  publish: z.boolean(),
  featuredImageUpload: z.boolean(),
  seoMetadata: z.boolean(),
  categories: z.boolean(),
  tags: z.boolean(),
  statusLookup: z.boolean(),
  asyncProcessing: z.boolean().optional().default(false),
  nativeScheduling: z.boolean().optional().default(false),
});

export type GwaCapabilities = z.infer<typeof gwaCapabilitiesSchema>;

export const gwaHealthResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["healthy", "degraded", "error"]),
  connector: z.literal("growwithai-website-connector"),
  connectorVersion: z.string().min(1),
  protocolVersion: z.string().min(1),
  schemaVersion: z.string().optional(),
  siteId: z.string().min(1),
  framework: z.string().min(1).optional(),
  authenticationReady: z.boolean(),
  databaseAdapterReady: z.boolean().optional().default(true),
  capabilities: gwaCapabilitiesSchema,
  timestamp: z.string().optional(),
});

export type GwaHealthResponse = z.infer<typeof gwaHealthResponseSchema>;

export const gwaFeaturedImageSchema = z.object({
  url: z.string().url().max(2048),
  altText: z.string().max(400).default(""),
  mimeType: z.string().max(120).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export const gwaArticleUpsertRequestSchema = z.object({
  schemaVersion: z.string().default(GWA_PAYLOAD_SCHEMA_VERSION),
  externalArticleId: z.string().min(1).max(160),
  title: z.string().min(1).max(300),
  slug: z.string().min(1).max(160),
  excerpt: z.string().max(2000).optional().default(""),
  contentHtml: z.string().min(1),
  contentMarkdown: z.string().optional().default(""),
  seoTitle: z.string().max(300).optional().default(""),
  seoDescription: z.string().max(600).optional().default(""),
  canonicalUrl: z.string().max(1000).nullable().optional(),
  featuredImage: gwaFeaturedImageSchema.nullable().optional(),
  categories: z.array(z.string().max(100)).max(25).optional().default([]),
  tags: z.array(z.string().max(100)).max(50).optional().default([]),
  author: z
    .object({
      name: z.string().max(120),
      brandName: z.string().max(160).optional(),
      email: z.string().email().optional(),
    })
    .optional(),
  status: z.enum(["draft", "published", "scheduled"]),
  publishedAt: z.string().nullable().optional(),
  scheduledFor: z.string().nullable().optional(),
  language: z.string().min(2).max(20).optional().default("en"),
  schemaJsonLd: z.record(z.unknown()).nullable().optional(),
  isTestArticle: z.boolean().optional().default(false),
  testId: z.string().max(120).nullable().optional(),
});

export type GwaArticleUpsertRequest = z.infer<typeof gwaArticleUpsertRequestSchema>;

export const gwaArticlePatchRequestSchema = z
  .object({
    title: z.string().min(1).max(300).optional(),
    slug: z.string().min(1).max(160).optional(),
    excerpt: z.string().max(2000).optional(),
    contentHtml: z.string().min(1).optional(),
    contentMarkdown: z.string().optional(),
    seoTitle: z.string().max(300).optional(),
    seoDescription: z.string().max(600).optional(),
    canonicalUrl: z.string().max(1000).nullable().optional(),
    featuredImage: gwaFeaturedImageSchema.nullable().optional(),
    categories: z.array(z.string().max(100)).max(25).optional(),
    tags: z.array(z.string().max(100)).max(50).optional(),
    author: z
      .object({
        name: z.string().max(120),
        brandName: z.string().max(160).optional(),
        email: z.string().email().optional(),
      })
      .optional(),
    status: z.enum(["draft", "published", "scheduled"]).optional(),
    publishedAt: z.string().nullable().optional(),
    scheduledFor: z.string().nullable().optional(),
    language: z.string().min(2).max(20).optional(),
    schemaJsonLd: z.record(z.unknown()).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "At least one field must be supplied for update.",
  });

export type GwaArticlePatchRequest = z.infer<typeof gwaArticlePatchRequestSchema>;

export const gwaArticleResultSchema = z.object({
  ok: z.boolean(),
  externalArticleId: z.string().min(1),
  customerArticleId: z.string().min(1),
  slug: z.string().min(1),
  status: z.enum(["draft", "published", "scheduled", "processing"]),
  publishedUrl: z.string().nullable().optional(),
  featuredImageUrl: z.string().nullable().optional(),
  unsupportedFields: z.array(z.string()).optional().default([]),
  updatedAt: z.string(),
  deduplicated: z.boolean().optional().default(false),
  operationId: z.string().nullable().optional(),
});

export type GwaArticleResult = z.infer<typeof gwaArticleResultSchema>;

export const gwaAsyncOperationSchema = z.object({
  ok: z.boolean(),
  operationId: z.string().min(1),
  status: z.enum(["pending", "processing", "completed", "failed"]),
  result: gwaArticleResultSchema.nullable().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .nullable()
    .optional(),
  updatedAt: z.string(),
});

export type GwaAsyncOperation = z.infer<typeof gwaAsyncOperationSchema>;

export const gwaErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional(),
  }),
});

export type GwaErrorResponse = z.infer<typeof gwaErrorResponseSchema>;

export interface GwaCanonicalSignatureInput {
  method: string;
  path: string;
  timestamp: string | number;
  nonce: string;
  contentSha256: string;
  idempotencyKey?: string | null;
}

/**
 * Exact canonical newline-delimited string shared identically by Node/TS, PHP, and Python SDKs.
 */
export function buildCanonicalSigningString(input: GwaCanonicalSignatureInput): string {
  const method = input.method.trim().toUpperCase();
  const normalizedPath = input.path.trim() || "/";
  const ts = String(input.timestamp).trim();
  const nonce = input.nonce.trim();
  const bodyHash = input.contentSha256.trim().toLowerCase();
  const idem = (input.idempotencyKey ?? "").trim();
  return `${method}\n${normalizedPath}\n${ts}\n${nonce}\n${bodyHash}\n${idem}`;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function evaluateSdkCompatibility(params: {
  sdkVersion?: string | null;
  protocolVersion?: string | null;
  minSupportedSdkVersion?: string;
  currentSdkVersion?: string;
}): {
  compatible: boolean;
  updateRecommended: boolean;
  reason: string | null;
} {
  const minVer = params.minSupportedSdkVersion || GWA_MIN_SUPPORTED_SDK_VERSION;
  const curVer = params.currentSdkVersion || GWA_CURRENT_SDK_VERSION;

  if (params.protocolVersion && params.protocolVersion !== GWA_PROTOCOL_VERSION && params.protocolVersion !== "2026-01") {
    return {
      compatible: false,
      updateRecommended: true,
      reason: `Unsupported protocol version "${params.protocolVersion}". Upgrade SDK to protocol v${GWA_PROTOCOL_VERSION}.`,
    };
  }
  if (!params.sdkVersion) {
    return {
      compatible: true,
      updateRecommended: false,
      reason: null,
    };
  }
  if (compareSemver(params.sdkVersion, minVer) < 0) {
    return {
      compatible: false,
      updateRecommended: true,
      reason: `Connector SDK v${params.sdkVersion} is below minimum supported v${minVer}. Update package to v${curVer}.`,
    };
  }
  if (compareSemver(params.sdkVersion, curVer) < 0) {
    return {
      compatible: true,
      updateRecommended: true,
      reason: `Connector SDK v${params.sdkVersion} is compatible, but v${curVer} is available.`,
    };
  }
  return { compatible: true, updateRecommended: false, reason: null };
}
