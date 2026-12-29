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

interface SqliteStatementLike {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

function loadNodeSqliteModule(): {
  DatabaseSync: new (filePath: string) => SqliteDbLike;
} {
  // Node 22.5+ exposes `process.getBuiltinModule("node:sqlite")` without triggering bundler static require analysis.
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const builtin = getBuiltin?.("node:sqlite") as
    | { DatabaseSync?: new (filePath: string) => SqliteDbLike }
    | undefined;
  if (builtin?.DatabaseSync) {
    return { DatabaseSync: builtin.DatabaseSync };
  }
  throw new Error(
    "Built-in `node:sqlite` requires Node.js >= 22.5. On older Node versions, use JsonFileConnectorStore, Prisma, or PostgreSQL."
  );
}

export function isNodeSqliteAvailable(): boolean {
  try {
    loadNodeSqliteModule();
    return true;
  } catch {
    return false;
  }
}

function openNodeSqlite(dbPath: string): SqliteDbLike {
  const sqlite = loadNodeSqliteModule();
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  return new sqlite.DatabaseSync(dbPath);
}

export interface NodeSqliteConnectorStoreOptions {
  dbPath: string;
  siteUrl: string;
  blogBasePath?: string;
  mediaOutputDir?: string;
  mediaPublicPrefix?: string;
}

export class NodeSqliteConnectorStore
  implements ConnectorDatabaseAdapter, NonceStore, IdempotencyStore, OperationStore
{
  private readonly db: SqliteDbLike;
  private readonly siteUrl: string;
  private readonly blogBasePath: string;
  private readonly mediaOutputDir: string | null;
  private readonly mediaPublicPrefix: string;

  constructor(options: NodeSqliteConnectorStoreOptions) {
    this.db = openNodeSqlite(options.dbPath);
    this.siteUrl = options.siteUrl.replace(/\/$/, "");
    this.blogBasePath = `/${(options.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
    this.mediaOutputDir = options.mediaOutputDir || null;
    this.mediaPublicPrefix = (options.mediaPublicPrefix || "/uploads/gwa").replace(/\/$/, "");
    if (this.mediaOutputDir) {
      fs.mkdirSync(this.mediaOutputDir, { recursive: true });
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS gwa_articles (
        customer_article_id TEXT PRIMARY KEY,
        external_article_id TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT '',
        content_html TEXT NOT NULL,
        content_markdown TEXT NOT NULL DEFAULT '',
        seo_title TEXT NOT NULL DEFAULT '',
        seo_description TEXT NOT NULL DEFAULT '',
        canonical_url TEXT,
        featured_image_url TEXT,
        featured_image_alt_text TEXT,
        categories_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        author_name TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        published_url TEXT,
        published_at TEXT,
        scheduled_for TEXT,
        language TEXT NOT NULL DEFAULT 'en',
        schema_json_ld TEXT,
        is_test_article INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gwa_nonces (
        site_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (site_id, nonce)
      );

      CREATE INDEX IF NOT EXISTS gwa_nonces_exp_idx ON gwa_nonces(expires_at);

      CREATE TABLE IF NOT EXISTS gwa_idempotency (
        site_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (site_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS gwa_operations (
        operation_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        result_json TEXT,
        error_json TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  }

  private mapRow(row: Record<string, unknown>): ConnectorArticleRecord {
    return {
      externalArticleId: String(row.external_article_id),
      customerArticleId: String(row.customer_article_id),
      slug: String(row.slug),
      title: String(row.title),
      excerpt: String(row.excerpt || ""),
      contentHtml: String(row.content_html || ""),
      contentMarkdown: String(row.content_markdown || ""),
      seoTitle: String(row.seo_title || ""),
      seoDescription: String(row.seo_description || ""),
      canonicalUrl: row.canonical_url ? String(row.canonical_url) : null,
      featuredImageUrl: row.featured_image_url ? String(row.featured_image_url) : null,
      featuredImageAltText: row.featured_image_alt_text ? String(row.featured_image_alt_text) : null,
      categories: JSON.parse(String(row.categories_json || "[]")) as string[],
      tags: JSON.parse(String(row.tags_json || "[]")) as string[],
      authorName: row.author_name ? String(row.author_name) : null,
      status: (String(row.status) as ConnectorArticleRecord["status"]) || "draft",
      publishedUrl: row.published_url ? String(row.published_url) : null,
      publishedAt: row.published_at ? String(row.published_at) : null,
      scheduledFor: row.scheduled_for ? String(row.scheduled_for) : null,
      language: String(row.language || "en"),
      schemaJsonLd: row.schema_json_ld ? (JSON.parse(String(row.schema_json_ld)) as Record<string, unknown>) : null,
      isTestArticle: Number(row.is_test_article || 0) === 1,
      updatedAt: String(row.updated_at),
    };
  }

  async healthCheck(): Promise<boolean> {
    const r = this.db.prepare("SELECT 1 AS ok").get();
    return Number(r?.ok) === 1;
  }

  async reserveNonce(params: NonceReserveParams): Promise<boolean> {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const expiresAt = params.timestampSec + params.ttlSeconds;
    this.db.prepare("DELETE FROM gwa_nonces WHERE expires_at <= ?").run(nowSec);
    try {
      const info = this.db
        .prepare(
          "INSERT INTO gwa_nonces (site_id, nonce, expires_at, created_at) VALUES (?, ?, ?, ?)"
        )
        .run(params.siteId, params.nonce, expiresAt, nowSec);
      return info.changes > 0;
    } catch {
      return false;
    }
  }

  async getIdempotencyRecord(siteId: string, key: string): Promise<IdempotencyRecord | null> {
    const row = this.db
      .prepare("SELECT status_code, response_json, created_at FROM gwa_idempotency WHERE site_id = ? AND idempotency_key = ?")
      .get(siteId, key);
    if (!row) return null;
    return {
      statusCode: Number(row.status_code),
      body: JSON.parse(String(row.response_json)) as Record<string, unknown>,
      createdAt: String(row.created_at),
    };
  }

  async saveIdempotencyRecord(siteId: string, key: string, record: IdempotencyRecord): Promise<void> {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO gwa_idempotency (site_id, idempotency_key, status_code, response_json, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(siteId, key, record.statusCode, JSON.stringify(record.body), record.createdAt);
  }

  async getOperation(operationId: string): Promise<GwaAsyncOperation | null> {
    const row = this.db
      .prepare("SELECT * FROM gwa_operations WHERE operation_id = ?")
      .get(operationId);
    if (!row) return null;
    return {
      ok: String(row.status) !== "failed",
      operationId: String(row.operation_id),
      status: String(row.status) as GwaAsyncOperation["status"],
      result: row.result_json ? JSON.parse(String(row.result_json)) : null,
      error: row.error_json ? JSON.parse(String(row.error_json)) : null,
      updatedAt: String(row.updated_at),
    };
  }

  async saveOperation(operation: GwaAsyncOperation): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO gwa_operations (operation_id, status, result_json, error_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(operation_id) DO UPDATE SET status=excluded.status, result_json=excluded.result_json, error_json=excluded.error_json, updated_at=excluded.updated_at`
      )
      .run(
        operation.operationId,
        operation.status,
        operation.result ? JSON.stringify(operation.result) : null,
        operation.error ? JSON.stringify(operation.error) : null,
        operation.updatedAt
      );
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
    const row = this.db
      .prepare("SELECT * FROM gwa_articles WHERE external_article_id = ?")
      .get(externalArticleId);
    return row ? this.mapRow(row) : null;
  }

  async getArticleStatus(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
    return this.findArticleByExternalId(externalArticleId);
  }

  async createArticle(
    article: GwaArticleUpsertRequest & { sanitizedHtml: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = await this.findArticleByExternalId(article.externalArticleId);
      if (existing) {
        this.db.exec("COMMIT");
        return existing;
      }

      const nowIso = new Date().toISOString();
      const safeSlug = sanitizeSlug(article.slug || article.title);
      const customerId = `art_${crypto.randomBytes(8).toString("hex")}`;
      const publishedUrl =
        article.status === "published" && !article.isTestArticle
          ? `${this.siteUrl}${this.blogBasePath}/${safeSlug}`
          : `${this.siteUrl}${this.blogBasePath}/preview/${safeSlug}`;

      this.db
        .prepare(
          `INSERT INTO gwa_articles (
            customer_article_id, external_article_id, slug, title, excerpt,
            content_html, content_markdown, seo_title, seo_description, canonical_url,
            featured_image_url, featured_image_alt_text, categories_json, tags_json,
            author_name, status, published_url, published_at, scheduled_for, language,
            schema_json_ld, is_test_article, updated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          customerId,
          article.externalArticleId,
          safeSlug,
          article.title,
          article.excerpt || "",
          article.sanitizedHtml,
          article.contentMarkdown || "",
          article.seoTitle || article.title,
          article.seoDescription || article.excerpt || "",
          article.canonicalUrl || publishedUrl,
          article.storedFeaturedImageUrl ?? article.featuredImage?.url ?? null,
          article.featuredImage?.altText ?? null,
          JSON.stringify(article.categories || []),
          JSON.stringify(article.tags || []),
          article.author?.name || article.author?.brandName || null,
          article.status,
          publishedUrl,
          article.publishedAt ?? (article.status === "published" ? nowIso : null),
          article.scheduledFor ?? null,
          article.language || "en",
          article.schemaJsonLd ? JSON.stringify(article.schemaJsonLd) : null,
          article.isTestArticle ? 1 : 0,
          nowIso,
          nowIso
        );

      const created = await this.findArticleByExternalId(article.externalArticleId);
      this.db.exec("COMMIT");
      if (!created) throw new Error("Failed to read inserted SQLite article record");
      return created;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  async updateArticle(
    externalArticleId: string,
    patch: GwaArticlePatchRequest & { sanitizedHtml?: string; storedFeaturedImageUrl?: string | null }
  ): Promise<ConnectorArticleRecord | null> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = await this.findArticleByExternalId(externalArticleId);
      if (!existing) {
        this.db.exec("COMMIT");
        return null;
      }

      const nextSlug = patch.slug ? sanitizeSlug(patch.slug) : existing.slug;
      const nextStatus = patch.status ?? existing.status;
      const nextUrl =
        nextStatus === "published" && !existing.isTestArticle
          ? `${this.siteUrl}${this.blogBasePath}/${nextSlug}`
          : existing.publishedUrl;
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE gwa_articles SET
            slug = ?, title = ?, excerpt = ?, content_html = ?, content_markdown = ?,
            seo_title = ?, seo_description = ?, canonical_url = ?, featured_image_url = ?,
            featured_image_alt_text = ?, categories_json = ?, tags_json = ?, status = ?,
            published_url = ?, published_at = ?, scheduled_for = ?, schema_json_ld = ?,
            updated_at = ?
          WHERE external_article_id = ?`
        )
        .run(
          nextSlug,
          patch.title ?? existing.title,
          patch.excerpt ?? existing.excerpt,
          patch.sanitizedHtml ?? existing.contentHtml,
          patch.contentMarkdown ?? existing.contentMarkdown,
          patch.seoTitle ?? existing.seoTitle,
          patch.seoDescription ?? existing.seoDescription,
          patch.canonicalUrl !== undefined ? patch.canonicalUrl : nextUrl,
          patch.storedFeaturedImageUrl !== undefined
            ? patch.storedFeaturedImageUrl
            : patch.featuredImage !== undefined
              ? patch.featuredImage?.url ?? null
              : existing.featuredImageUrl,
          patch.featuredImage !== undefined
            ? patch.featuredImage?.altText ?? null
            : existing.featuredImageAltText,
          JSON.stringify(patch.categories ?? existing.categories),
          JSON.stringify(patch.tags ?? existing.tags),
          nextStatus,
          nextUrl,
          patch.publishedAt !== undefined
            ? patch.publishedAt
            : nextStatus === "published" && !existing.publishedAt
              ? nowIso
              : existing.publishedAt,
          patch.scheduledFor !== undefined ? patch.scheduledFor : existing.scheduledFor,
          patch.schemaJsonLd !== undefined
            ? patch.schemaJsonLd
              ? JSON.stringify(patch.schemaJsonLd)
              : null
            : existing.schemaJsonLd
              ? JSON.stringify(existing.schemaJsonLd)
              : null,
          nowIso,
          externalArticleId
        );

      const updated = await this.findArticleByExternalId(externalArticleId);
      this.db.exec("COMMIT");
      return updated;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  listPublicArticles(): ConnectorArticleRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM gwa_articles WHERE is_test_article = 0 AND status = 'published' ORDER BY created_at DESC"
      )
      .all();
    return rows.map((r) => this.mapRow(r));
  }

  getPublicArticleBySlug(slug: string): ConnectorArticleRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM gwa_articles WHERE slug = ? AND is_test_article = 0 AND status = 'published' LIMIT 1"
      )
      .get(slug);
    return row ? this.mapRow(row) : null;
  }

  async deleteArticle(externalArticleId: string): Promise<boolean> {
    const info = this.db
      .prepare("DELETE FROM gwa_articles WHERE external_article_id = ?")
      .run(externalArticleId);
    return info.changes > 0;
  }

  close(): void {
    this.db.close();
  }
}

export function createNodeSqliteConnectorStore(options: NodeSqliteConnectorStoreOptions) {
  return new NodeSqliteConnectorStore(options);
}
