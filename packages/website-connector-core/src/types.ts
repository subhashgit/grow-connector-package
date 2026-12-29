import type {
  GwaArticlePatchRequest,
  GwaArticleResult,
  GwaArticleUpsertRequest,
  GwaAsyncOperation,
  GwaCapabilities,
} from "@growaimaster/website-connector-protocol";

export interface ConnectorKeyConfig {
  siteId: string;
  keyId: string;
  signingSecret: string;
  /** Optional rotated previous key still accepted until `secondaryExpiresAt`. */
  secondaryKeyId?: string | null;
  secondarySigningSecret?: string | null;
  secondaryExpiresAt?: string | Date | null;
  /** Key IDs explicitly revoked and always rejected with HTTP 401. */
  revokedKeyIds?: string[];
  /** Optional explicit Bearer token compatibility mode (disabled unless non-empty). */
  bearerToken?: string | null;
}

export interface ConnectorArticleRecord {
  externalArticleId: string;
  customerArticleId: string;
  slug: string;
  title: string;
  excerpt: string;
  contentHtml: string;
  contentMarkdown: string;
  seoTitle: string;
  seoDescription: string;
  canonicalUrl: string | null;
  featuredImageUrl: string | null;
  featuredImageAltText: string | null;
  categories: string[];
  tags: string[];
  authorName?: string | null;
  status: "draft" | "published" | "scheduled";
  publishedUrl: string | null;
  publishedAt: string | null;
  scheduledFor: string | null;
  language: string;
  schemaJsonLd?: Record<string, unknown> | null;
  isTestArticle?: boolean;
  unsupportedFields?: string[];
  updatedAt: string;
}

export interface ConnectorStoredImageInput {
  externalArticleId: string;
  slug: string;
  sourceUrl: string;
  buffer: Buffer;
  mimeType: string;
  filename: string;
  altText: string;
}

export interface ConnectorStoredImageResult {
  url: string;
  width?: number;
  height?: number;
}

export interface NonceReserveParams {
  siteId: string;
  nonce: string;
  timestampSec: number;
  ttlSeconds: number;
  nowSec?: number;
}

export interface NonceStore {
  /** Must atomically return `true` if newly reserved, `false` if already seen (replay). */
  reserveNonce(params: NonceReserveParams): Promise<boolean>;
}

export interface IdempotencyRecord {
  statusCode: number;
  body: Record<string, unknown>;
  createdAt: string;
}

export interface IdempotencyStore {
  getIdempotencyRecord(siteId: string, key: string): Promise<IdempotencyRecord | null>;
  saveIdempotencyRecord(siteId: string, key: string, record: IdempotencyRecord): Promise<void>;
}

export interface OperationStore {
  getOperation(operationId: string): Promise<GwaAsyncOperation | null>;
  saveOperation(operation: GwaAsyncOperation): Promise<void>;
}

export interface ConnectorDatabaseAdapter {
  createArticle(
    article: GwaArticleUpsertRequest & { sanitizedHtml: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord>;
  findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null>;
  updateArticle(
    externalArticleId: string,
    patch: GwaArticlePatchRequest & { sanitizedHtml?: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord | null>;
  getArticleStatus(externalArticleId: string): Promise<ConnectorArticleRecord | null>;
  storeFeaturedImage?(input: ConnectorStoredImageInput): Promise<ConnectorStoredImageResult>;
  deleteArticle?(externalArticleId: string): Promise<boolean>;
  listCapabilities?(): Partial<GwaCapabilities>;
  healthCheck?(): Promise<boolean>;
  storageMode?: "native" | "connector_fallback";
  databaseType?: "postgresql" | "mysql" | "mariadb" | "sqlite" | "mongodb" | "custom_orm" | "unknown";
  ormAdapter?: string;
  discoverSchema?(): Promise<import("@growaimaster/website-connector-protocol").GwaSchemaDiscoveryResponse>;
  validateMapping?(req: import("@growaimaster/website-connector-protocol").GwaMappingValidationRequest): Promise<import("@growaimaster/website-connector-protocol").GwaMappingValidationResponse>;
  previewMapping?(req: import("@growaimaster/website-connector-protocol").GwaMappingValidationRequest): Promise<import("@growaimaster/website-connector-protocol").GwaMappingValidationResponse>;
  revalidateCache?(req: import("@growaimaster/website-connector-protocol").GwaCacheRevalidateRequest): Promise<import("@growaimaster/website-connector-protocol").GwaCacheRevalidateResponse>;
  getSitemapStatus?(): Promise<import("@growaimaster/website-connector-protocol").GwaSitemapStatus>;
  updateSitemap?(entry: { url: string; slug: string; lastModified?: string; action?: "upsert" | "delete" }): Promise<import("@growaimaster/website-connector-protocol").GwaSitemapStatus>;
}

export interface RateLimiter {
  checkLimit(siteId: string, key: string): Promise<{ allowed: boolean; retryAfterSec?: number }>;
}

export interface ConnectorConfig {
  credentials: ConnectorKeyConfig;
  adapter: ConnectorDatabaseAdapter;
  nonceStore?: NonceStore;
  idempotencyStore?: IdempotencyStore;
  operationStore?: OperationStore;
  rateLimiter?: RateLimiter;
  /** Default true unless running local test server or behind internal local dev loop. */
  requireHttps?: boolean;
  /** Only intended for explicit unit/staging test runs; production refuses in-memory replay stores. */
  allowEphemeralNonceStore?: boolean;
  /** Optional explicit opt-in to asynchronous 202 article creation queued on customer side. */
  asyncMode?: boolean;
  /** Framework identifier reported cleanly on /health (e.g. "nextjs", "express", "node"). */
  framework?: string;
  /** Public base URL of customer blog (used when generating default published URLs). */
  siteUrl?: string;
  blogBasePath?: string;
  /** Override clock in seconds (deterministic testing). */
  nowSec?: () => number;
  maxTimestampSkewSeconds?: number;
  maxBodyBytes?: number;
  maxFeaturedImageBytes?: number;
  skipMediaFetchSsrfInTests?: boolean;
  customMediaFetcher?: (url: string) => Promise<{ buffer: Buffer; mimeType: string }>;
  /** Optional local raster media directory served safely from `GET /api/growaimaster/v1/media/:filename` (and legacy `/api/growwithai/v1/media/:filename`). */
  mediaPublicServeDir?: string;
  storageMode?: "native" | "connector_fallback";
  allowConnectorFallback?: boolean;
  cacheRevalidator?: (req: import("@growaimaster/website-connector-protocol").GwaCacheRevalidateRequest) => Promise<{ revalidatedPaths?: string[]; revalidatedTags?: string[]; message?: string }>;
  sitemapHandler?: {
    getStatus?(): Promise<import("@growaimaster/website-connector-protocol").GwaSitemapStatus>;
    update?(entry: { url: string; slug: string; lastModified?: string; action?: "upsert" | "delete" }): Promise<import("@growaimaster/website-connector-protocol").GwaSitemapStatus>;
  };
}

export interface NormalizedHttpRequest {
  method: string;
  /** Path + optional query string matching exact signed HTTP request URI target, e.g. `/api/growaimaster/v1/articles`. */
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string | Buffer;
  protocol?: string;
}

export interface NormalizedHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  binaryBody?: Buffer;
}
