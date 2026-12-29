import { z } from "zod";

export const GWA_PROTOCOL_VERSION = "1.0" as const;
export const GWA_PAYLOAD_SCHEMA_VERSION = "2026-01" as const;
export const GWA_MIN_SUPPORTED_SDK_VERSION = "1.0.0" as const;
export const GWA_CURRENT_SDK_VERSION = "2.0.0" as const;
export const GWA_BASE_PATH = "/api/growaimaster/v1" as const;
export const LEGACY_GWA_BASE_PATH = "/api/growwithai/v1" as const;
export const GWA_SUPPORTED_BASE_PATHS = [
  "/api/growaimaster/v1",
  "/api/growwithai/v1",
] as const;
export const GWA_CONNECTOR_NAME = "growaimaster-website-connector" as const;
export const LEGACY_GWA_CONNECTOR_NAME = "growwithai-website-connector" as const;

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
  connector: z.enum(["growaimaster-website-connector", "growwithai-website-connector"]),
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

export const gwaStorageModeSchema = z.enum(["native", "connector_fallback"]);
export type GwaStorageMode = z.infer<typeof gwaStorageModeSchema>;

export const gwaDatabaseTypeSchema = z.enum([
  "postgresql",
  "mysql",
  "mariadb",
  "sqlite",
  "mongodb",
  "custom_orm",
  "unknown",
]);
export type GwaDatabaseType = z.infer<typeof gwaDatabaseTypeSchema>;

export const gwaSchemaForeignKeySchema = z.object({
  targetTable: z.string().min(1),
  targetColumn: z.string().min(1),
  relationType: z
    .enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"])
    .optional(),
  labelColumnCandidates: z.array(z.string()).optional(),
});

export const gwaSchemaFieldSchema = z.object({
  name: z.string().min(1),
  dbColumn: z.string().optional(),
  dataType: z.string().min(1),
  rawType: z.string().optional(),
  nullable: z.boolean().default(true),
  hasDefault: z.boolean().default(false),
  defaultValue: z.unknown().optional(),
  isPrimaryKey: z.boolean().optional(),
  isUnique: z.boolean().optional(),
  maxLength: z.number().int().positive().nullable().optional(),
  enumValues: z.array(z.string()).optional(),
  foreignKey: gwaSchemaForeignKeySchema.nullable().optional(),
});
export type GwaSchemaField = z.infer<typeof gwaSchemaFieldSchema>;

export const gwaSchemaRelationshipSchema = z.object({
  name: z.string().min(1),
  relationType: z.enum(["belongsTo", "hasMany", "belongsToMany", "embedded"]),
  localField: z.string().min(1),
  targetModel: z.string().min(1),
  targetTable: z.string().min(1),
  foreignKeyColumn: z.string().optional(),
  joinTable: z.string().optional(),
  targetFields: z.array(z.string()).optional(),
});
export type GwaSchemaRelationship = z.infer<typeof gwaSchemaRelationshipSchema>;

export const gwaSchemaModelSchema = z.object({
  name: z.string().min(1),
  tableName: z.string().min(1),
  schemaName: z.string().optional(),
  ormModelName: z.string().optional(),
  confidenceScore: z.number().min(0).max(100),
  matchedSignals: z.array(z.string()).default([]),
  rowCountEstimate: z.number().int().nonnegative().nullable().optional(),
  fields: z.array(gwaSchemaFieldSchema).default([]),
  relationships: z.array(gwaSchemaRelationshipSchema).default([]),
});
export type GwaSchemaModel = z.infer<typeof gwaSchemaModelSchema>;

export const gwaFieldMappingEntrySchema = z.object({
  targetField: z.string().min(1),
  transform: z
    .enum([
      "direct",
      "html_to_markdown",
      "markdown_to_html",
      "json_stringify",
      "slugify",
      "array_join",
      "lookup_or_create",
      "boolean_flag",
    ])
    .default("direct"),
  defaultValue: z.unknown().optional(),
  confidence: z.number().min(0).max(100).optional(),
  source: z.enum(["auto", "manual"]).optional(),
});
export type GwaFieldMappingEntry = z.infer<typeof gwaFieldMappingEntrySchema>;

export const gwaRelationshipMappingSchema = z
  .object({
    author: z
      .object({
        strategy: z.enum(["fixed_id", "lookup_or_create", "embedded_object", "text_column", "none"]),
        targetTable: z.string().optional(),
        foreignKeyField: z.string().optional(),
        matchField: z.string().optional(),
        defaultAuthorId: z.union([z.string(), z.number()]).optional(),
        defaultAuthorName: z.string().optional(),
        defaultAuthorEmail: z.string().optional(),
        payloadFields: z.record(z.string()).optional(),
      })
      .optional(),
    category: z
      .object({
        strategy: z.enum([
          "fixed_id",
          "lookup_or_create",
          "join_table",
          "string_array",
          "text_column",
          "none",
        ]),
        targetTable: z.string().optional(),
        foreignKeyField: z.string().optional(),
        joinTable: z.string().optional(),
        matchField: z.string().optional(),
        defaultCategoryId: z.union([z.string(), z.number()]).optional(),
        defaultCategoryName: z.string().optional(),
        allowCreate: z.boolean().optional(),
      })
      .optional(),
    tags: z
      .object({
        strategy: z.enum(["many_to_many", "string_array", "comma_separated", "json_array", "none"]),
        targetTable: z.string().optional(),
        joinTable: z.string().optional(),
        localKey: z.string().optional(),
        foreignKey: z.string().optional(),
        tagNameField: z.string().optional(),
        tagSlugField: z.string().optional(),
        allowCreate: z.boolean().optional(),
      })
      .optional(),
    featuredImage: z
      .object({
        strategy: z.enum(["url_column", "media_table_fk", "embedded_json", "none"]),
        urlField: z.string().optional(),
        altField: z.string().optional(),
        mediaTable: z.string().optional(),
        foreignKeyField: z.string().optional(),
      })
      .optional(),
    customMetadata: z.record(z.unknown()).optional(),
  })
  .passthrough();
export type GwaRelationshipMapping = z.infer<typeof gwaRelationshipMappingSchema>;

export const gwaFieldMappingConfigSchema = z.object({
  mappingMode: z.enum(["auto", "manual"]).default("auto"),
  targetModel: z.string().min(1),
  targetTable: z.string().min(1),
  schemaVersionHash: z.string().min(1),
  confidenceScore: z.number().min(0).max(100).optional(),
  fields: z.record(gwaFieldMappingEntrySchema),
  statusTranslations: z.record(z.unknown()).optional(),
  defaultValues: z.record(z.unknown()).optional(),
  relationshipMapping: gwaRelationshipMappingSchema.optional(),
});
export type GwaFieldMappingConfig = z.infer<typeof gwaFieldMappingConfigSchema>;

export const gwaSchemaDiscoveryResponseSchema = z.object({
  ok: z.boolean(),
  storageMode: gwaStorageModeSchema,
  databaseType: gwaDatabaseTypeSchema,
  ormAdapter: z.string().nullable().optional(),
  schemaVersionHash: z.string().min(1),
  candidateModels: z.array(gwaSchemaModelSchema),
  recommendedModel: z.string().nullable().optional(),
  suggestedMapping: gwaFieldMappingConfigSchema.nullable().optional(),
  suggestedRelationships: gwaRelationshipMappingSchema.optional(),
  suggestedStatusTranslations: z.record(z.unknown()).optional(),
  discoveredAt: z.string(),
});
export type GwaSchemaDiscoveryResponse = z.infer<typeof gwaSchemaDiscoveryResponseSchema>;

export const gwaMappingValidationRequestSchema = z.object({
  targetModel: z.string().min(1),
  schemaVersionHash: z.string().optional(),
  mapping: z.record(z.union([z.string(), gwaFieldMappingEntrySchema])),
  relationshipMapping: gwaRelationshipMappingSchema.optional(),
  statusTranslations: z.record(z.unknown()).optional(),
  defaultValues: z.record(z.unknown()).optional(),
  sampleArticle: z.record(z.unknown()).optional(),
});
export type GwaMappingValidationRequest = z.infer<typeof gwaMappingValidationRequestSchema>;

export const gwaMappingValidationResponseSchema = z.object({
  ok: z.boolean(),
  valid: z.boolean(),
  targetModel: z.string(),
  schemaVersionHash: z.string(),
  driftDetected: z.boolean().default(false),
  requiredMissing: z.array(z.string()).default([]),
  typeMismatches: z
    .array(
      z.object({
        targetField: z.string(),
        expectedType: z.string(),
        actualType: z.string(),
        reason: z.string(),
      })
    )
    .default([]),
  fkIssues: z.array(z.string()).default([]),
  errors: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  dryRunRecord: z.record(z.unknown()).optional(),
  dryRunRelationalOps: z.array(z.record(z.unknown())).optional(),
});
export type GwaMappingValidationResponse = z.infer<typeof gwaMappingValidationResponseSchema>;

export const gwaCacheRevalidateRequestSchema = z.object({
  paths: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  slug: z.string().optional(),
});
export type GwaCacheRevalidateRequest = z.infer<typeof gwaCacheRevalidateRequestSchema>;

export const gwaCacheRevalidateResponseSchema = z.object({
  ok: z.boolean(),
  revalidatedPaths: z.array(z.string()).default([]),
  revalidatedTags: z.array(z.string()).default([]),
  message: z.string().optional(),
});
export type GwaCacheRevalidateResponse = z.infer<typeof gwaCacheRevalidateResponseSchema>;

export const gwaSitemapStatusSchema = z.object({
  ok: z.boolean(),
  supported: z.boolean(),
  sitemapUrl: z.string().nullable().optional(),
  totalUrls: z.number().int().nonnegative().optional(),
  lastUpdatedAt: z.string().nullable().optional(),
});
export type GwaSitemapStatus = z.infer<typeof gwaSitemapStatusSchema>;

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
