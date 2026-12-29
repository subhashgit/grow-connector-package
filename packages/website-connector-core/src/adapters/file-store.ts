import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  GwaArticlePatchRequest,
  GwaArticleUpsertRequest,
  GwaAsyncOperation,
} from "@growaimaster/website-connector-protocol";
import { sanitizeSlug } from "../sanitize.js";
import type {
  ConnectorArticleRecord,
  ConnectorDatabaseAdapter,
  ConnectorStoredImageInput,
  ConnectorStoredImageResult,
  IdempotencyRecord,
  IdempotencyStore,
  NonceReserveParams,
  NonceStore,
  OperationStore,
} from "../types.js";

export interface JsonFileConnectorStoreOptions {
  filePath: string;
  siteUrl: string;
  blogBasePath?: string;
  mediaOutputDir?: string;
  mediaPublicPrefix?: string;
}

interface StoredFileState {
  articles: Record<string, ConnectorArticleRecord>;
  nonces: Record<string, number>;
  idempotency: Record<string, IdempotencyRecord>;
  operations: Record<string, GwaAsyncOperation>;
}

function emptyState(): StoredFileState {
  return { articles: {}, nonces: {}, idempotency: {}, operations: {} };
}

/**
 * Zero-dependency persistent JSON file store compatible with Node.js 18, 20, and 22+
 * when built-in `node:sqlite` is unavailable. Uses atomic temp-file renames on writes.
 */
export class JsonFileConnectorStore
  implements ConnectorDatabaseAdapter, NonceStore, IdempotencyStore, OperationStore
{
  private readonly filePath: string;
  private readonly siteUrl: string;
  private readonly blogBasePath: string;
  private readonly mediaOutputDir: string | null;
  private readonly mediaPublicPrefix: string;

  constructor(options: JsonFileConnectorStoreOptions) {
    this.filePath = path.resolve(options.filePath);
    this.siteUrl = options.siteUrl.replace(/\/$/, "");
    this.blogBasePath = `/${(options.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
    this.mediaOutputDir = options.mediaOutputDir || null;
    this.mediaPublicPrefix = (options.mediaPublicPrefix || "/api/growaimaster/v1/media").replace(/\/$/, "");
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (this.mediaOutputDir) {
      fs.mkdirSync(this.mediaOutputDir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this.writeState(emptyState());
    }
  }

  private readState(): StoredFileState {
    try {
      if (!fs.existsSync(this.filePath)) return emptyState();
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return emptyState();
      const parsed = JSON.parse(raw) as Partial<StoredFileState>;
      return {
        articles: parsed.articles && typeof parsed.articles === "object" ? parsed.articles : {},
        nonces: parsed.nonces && typeof parsed.nonces === "object" ? parsed.nonces : {},
        idempotency: parsed.idempotency && typeof parsed.idempotency === "object" ? parsed.idempotency : {},
        operations: parsed.operations && typeof parsed.operations === "object" ? parsed.operations : {},
      };
    } catch {
      return emptyState();
    }
  }

  private writeState(state: StoredFileState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  async healthCheck(): Promise<boolean> {
    fs.accessSync(path.dirname(this.filePath), fs.constants.R_OK | fs.constants.W_OK);
    return true;
  }

  async reserveNonce(params: NonceReserveParams): Promise<boolean> {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const expiresAt = params.timestampSec + params.ttlSeconds;
    const key = `${params.siteId}:${params.nonce}`;
    const state = this.readState();
    for (const [k, exp] of Object.entries(state.nonces)) {
      if (exp <= nowSec) delete state.nonces[k];
    }
    if (state.nonces[key] && state.nonces[key] > nowSec) {
      this.writeState(state);
      return false;
    }
    state.nonces[key] = expiresAt;
    this.writeState(state);
    return true;
  }

  async getIdempotencyRecord(siteId: string, key: string): Promise<IdempotencyRecord | null> {
    const state = this.readState();
    return state.idempotency[`${siteId}:${key}`] ?? null;
  }

  async saveIdempotencyRecord(siteId: string, key: string, record: IdempotencyRecord): Promise<void> {
    const state = this.readState();
    const composite = `${siteId}:${key}`;
    if (!state.idempotency[composite]) {
      state.idempotency[composite] = record;
      this.writeState(state);
    }
  }

  async getOperation(operationId: string): Promise<GwaAsyncOperation | null> {
    const state = this.readState();
    return state.operations[operationId] ?? null;
  }

  async saveOperation(operation: GwaAsyncOperation): Promise<void> {
    const state = this.readState();
    state.operations[operation.operationId] = operation;
    this.writeState(state);
  }

  async storeFeaturedImage(input: ConnectorStoredImageInput): Promise<ConnectorStoredImageResult> {
    if (!this.mediaOutputDir) {
      return { url: input.sourceUrl };
    }
    const safeExt = path.extname(input.filename).replace(/[^a-z0-9.]/gi, "") || ".png";
    const safeSlug = sanitizeSlug(input.slug || input.externalArticleId).slice(0, 60);
    const fname = `${safeSlug}-${crypto.createHash("sha256").update(input.buffer).digest("hex").slice(0, 10)}${safeExt}`;
    const fullPath = path.join(this.mediaOutputDir, fname);
    fs.writeFileSync(fullPath, input.buffer);
    return { url: `${this.siteUrl}${this.mediaPublicPrefix}/${fname}` };
  }

  async findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
    const state = this.readState();
    return state.articles[externalArticleId] ?? null;
  }

  async getArticleStatus(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
    return this.findArticleByExternalId(externalArticleId);
  }

  async createArticle(
    article: GwaArticleUpsertRequest & { sanitizedHtml: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord> {
    const state = this.readState();
    const existing = state.articles[article.externalArticleId];
    if (existing) return existing;

    const safeSlug = sanitizeSlug(article.slug || article.title);
    const customerArticleId = `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const computedUrl = `${this.siteUrl}${this.blogBasePath}/${safeSlug}`;
    const publishedUrl = article.isTestArticle ? null : computedUrl;

    const record: ConnectorArticleRecord = {
      externalArticleId: article.externalArticleId,
      customerArticleId,
      slug: safeSlug,
      title: article.title,
      excerpt: article.excerpt || "",
      contentHtml: article.sanitizedHtml,
      contentMarkdown: article.contentMarkdown || "",
      seoTitle: article.seoTitle || article.title,
      seoDescription: article.seoDescription || article.excerpt || "",
      canonicalUrl: article.canonicalUrl ?? publishedUrl,
      featuredImageUrl: article.storedFeaturedImageUrl ?? article.featuredImage?.url ?? null,
      featuredImageAltText: article.featuredImage?.altText ?? null,
      categories: article.categories || [],
      tags: article.tags || [],
      authorName: article.author?.name ?? null,
      status: article.status,
      publishedUrl,
      publishedAt: article.publishedAt ?? (article.status === "published" ? nowIso : null),
      scheduledFor: article.scheduledFor ?? null,
      language: article.language || "en",
      schemaJsonLd: article.schemaJsonLd ?? null,
      isTestArticle: Boolean(article.isTestArticle),
      updatedAt: nowIso,
    };

    state.articles[article.externalArticleId] = record;
    this.writeState(state);
    return record;
  }

  async updateArticle(
    externalArticleId: string,
    patch: GwaArticlePatchRequest & { sanitizedHtml?: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord | null> {
    const state = this.readState();
    const existing = state.articles[externalArticleId];
    if (!existing) return null;

    const nextSlug = patch.slug ? sanitizeSlug(patch.slug) : existing.slug;
    const nextStatus = patch.status ?? existing.status;
    const nextUrl =
      nextStatus === "published" && !existing.isTestArticle
        ? `${this.siteUrl}${this.blogBasePath}/${nextSlug}`
        : existing.publishedUrl;
    const nowIso = new Date().toISOString();

    const updated: ConnectorArticleRecord = {
      ...existing,
      slug: nextSlug,
      title: patch.title ?? existing.title,
      excerpt: patch.excerpt ?? existing.excerpt,
      contentHtml: patch.sanitizedHtml ?? existing.contentHtml,
      contentMarkdown: patch.contentMarkdown ?? existing.contentMarkdown,
      seoTitle: patch.seoTitle ?? existing.seoTitle,
      seoDescription: patch.seoDescription ?? existing.seoDescription,
      canonicalUrl: patch.canonicalUrl !== undefined ? patch.canonicalUrl : nextUrl,
      featuredImageUrl:
        patch.storedFeaturedImageUrl !== undefined
          ? patch.storedFeaturedImageUrl
          : patch.featuredImage !== undefined
            ? patch.featuredImage?.url ?? null
            : existing.featuredImageUrl,
      featuredImageAltText:
        patch.featuredImage !== undefined
          ? patch.featuredImage?.altText ?? null
          : existing.featuredImageAltText,
      categories: patch.categories ?? existing.categories,
      tags: patch.tags ?? existing.tags,
      status: nextStatus,
      publishedUrl: nextUrl,
      publishedAt:
        patch.publishedAt !== undefined
          ? patch.publishedAt
          : nextStatus === "published" && !existing.publishedAt
            ? nowIso
            : existing.publishedAt,
      scheduledFor: patch.scheduledFor !== undefined ? patch.scheduledFor : existing.scheduledFor,
      schemaJsonLd: patch.schemaJsonLd !== undefined ? patch.schemaJsonLd : existing.schemaJsonLd,
      updatedAt: nowIso,
    };

    state.articles[externalArticleId] = updated;
    this.writeState(state);
    return updated;
  }

  async deleteArticle(externalArticleId: string): Promise<boolean> {
    const state = this.readState();
    if (!state.articles[externalArticleId]) return false;
    delete state.articles[externalArticleId];
    this.writeState(state);
    return true;
  }

  listPublicArticles(): ConnectorArticleRecord[] {
    const state = this.readState();
    return Object.values(state.articles)
      .filter((a) => !a.isTestArticle && a.status === "published")
      .sort((a, b) => Date.parse(b.publishedAt || b.updatedAt) - Date.parse(a.publishedAt || a.updatedAt));
  }

  getPublicArticleBySlug(slug: string): ConnectorArticleRecord | null {
    const state = this.readState();
    return (
      Object.values(state.articles).find(
        (a) => a.slug === slug && !a.isTestArticle && a.status === "published"
      ) ?? null
    );
  }
}

export function createJsonFileConnectorStore(options: JsonFileConnectorStoreOptions) {
  return new JsonFileConnectorStore(options);
}
