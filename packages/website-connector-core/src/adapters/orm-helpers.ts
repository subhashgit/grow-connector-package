import type {
  ConnectorArticleRecord,
  ConnectorDatabaseAdapter,
  ConnectorStoredImageInput,
  ConnectorStoredImageResult,
  IdempotencyRecord,
  IdempotencyStore,
  NonceReserveParams,
  NonceStore,
} from "../types.js";

/**
 * Wraps any Prisma Client + model delegates (customer blog Post model + connector nonce/idempotency models)
 * into a transactional `ConnectorDatabaseAdapter` + `NonceStore` + `IdempotencyStore` without forcing schema changes.
 */
export function createPrismaConnectorAdapter(params: {
  prisma: {
    $transaction?: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
  };
  createArticle: (
    data: Parameters<ConnectorDatabaseAdapter["createArticle"]>[0],
    tx?: unknown
  ) => Promise<ConnectorArticleRecord>;
  findArticleByExternalId: (
    externalArticleId: string,
    tx?: unknown
  ) => Promise<ConnectorArticleRecord | null>;
  updateArticle: (
    externalArticleId: string,
    patch: Parameters<ConnectorDatabaseAdapter["updateArticle"]>[1],
    tx?: unknown
  ) => Promise<ConnectorArticleRecord | null>;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
  reserveNonce: NonceStore["reserveNonce"];
  getIdempotencyRecord?: IdempotencyStore["getIdempotencyRecord"];
  saveIdempotencyRecord?: IdempotencyStore["saveIdempotencyRecord"];
}): {
  adapter: ConnectorDatabaseAdapter;
  nonceStore: NonceStore;
  idempotencyStore?: IdempotencyStore;
} {
  const adapter: ConnectorDatabaseAdapter = {
    async createArticle(article) {
      if (params.prisma.$transaction) {
        return params.prisma.$transaction(async (tx) => {
          const existing = await params.findArticleByExternalId(article.externalArticleId, tx);
          if (existing) return existing;
          return params.createArticle(article, tx);
        });
      }
      const existing = await params.findArticleByExternalId(article.externalArticleId);
      if (existing) return existing;
      return params.createArticle(article);
    },
    findArticleByExternalId: (id) => params.findArticleByExternalId(id),
    async updateArticle(externalArticleId, patch) {
      if (params.prisma.$transaction) {
        return params.prisma.$transaction(async (tx) =>
          params.updateArticle(externalArticleId, patch, tx)
        );
      }
      return params.updateArticle(externalArticleId, patch);
    },
    getArticleStatus: (id) => params.findArticleByExternalId(id),
    ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
  };

  return {
    adapter,
    nonceStore: { reserveNonce: params.reserveNonce },
    ...(params.getIdempotencyRecord && params.saveIdempotencyRecord
      ? {
          idempotencyStore: {
            getIdempotencyRecord: params.getIdempotencyRecord,
            saveIdempotencyRecord: params.saveIdempotencyRecord,
          },
        }
      : {}),
  };
}

/**
 * Wraps a `node-postgres` (`pg.Pool`) connection pool using parameterized SQL queries and
 * `INSERT ... ON CONFLICT DO NOTHING` / row transactions for strict concurrency & SQLi safety.
 */
export function createPgPoolConnectorStore(params: {
  pool: {
    query: <R = Record<string, unknown>>(
      text: string,
      values?: unknown[]
    ) => Promise<{ rows: R[]; rowCount?: number | null }>;
  };
  siteUrl: string;
  blogBasePath?: string;
  articlesTable?: string;
  noncesTable?: string;
  idempotencyTable?: string;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
}): {
  adapter: ConnectorDatabaseAdapter;
  nonceStore: NonceStore;
  idempotencyStore: IdempotencyStore;
} {
  const articlesTable = (params.articlesTable || "gwa_articles").replace(/[^a-zA-Z0-9_]/g, "");
  const noncesTable = (params.noncesTable || "gwa_nonces").replace(/[^a-zA-Z0-9_]/g, "");
  const idempTable = (params.idempotencyTable || "gwa_idempotency").replace(/[^a-zA-Z0-9_]/g, "");
  const baseUrl = params.siteUrl.replace(/\/$/, "");
  const blogBase = `/${(params.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;

  function mapPgRow(row: Record<string, unknown>): ConnectorArticleRecord {
    return {
      externalArticleId: String(row.external_article_id),
      customerArticleId: String(row.customer_article_id || row.id),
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
      categories: Array.isArray(row.categories) ? (row.categories as string[]) : [],
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
      status: (String(row.status) as ConnectorArticleRecord["status"]) || "draft",
      publishedUrl: row.published_url ? String(row.published_url) : null,
      publishedAt: row.published_at ? new Date(String(row.published_at)).toISOString() : null,
      scheduledFor: row.scheduled_for ? new Date(String(row.scheduled_for)).toISOString() : null,
      language: String(row.language || "en"),
      updatedAt: new Date(String(row.updated_at || Date.now())).toISOString(),
    };
  }

  return {
    nonceStore: {
      async reserveNonce(p: NonceReserveParams) {
        const expIso = new Date((p.timestampSec + p.ttlSeconds) * 1000).toISOString();
        await params.pool.query(`DELETE FROM ${noncesTable} WHERE expires_at <= NOW()`);
        const res = await params.pool.query(
          `INSERT INTO ${noncesTable} (site_id, nonce, expires_at) VALUES ($1, $2, $3) ON CONFLICT (site_id, nonce) DO NOTHING`,
          [p.siteId, p.nonce, expIso]
        );
        return (res.rowCount ?? res.rows.length) > 0;
      },
    },
    idempotencyStore: {
      async getIdempotencyRecord(siteId, key): Promise<IdempotencyRecord | null> {
        const res = await params.pool.query(
          `SELECT status_code, response_json, created_at FROM ${idempTable} WHERE site_id = $1 AND idempotency_key = $2 LIMIT 1`,
          [siteId, key]
        );
        const row = res.rows[0];
        if (!row) return null;
        return {
          statusCode: Number(row.status_code),
          body: row.response_json as Record<string, unknown>,
          createdAt: String(row.created_at),
        };
      },
      async saveIdempotencyRecord(siteId, key, record) {
        await params.pool.query(
          `INSERT INTO ${idempTable} (site_id, idempotency_key, status_code, response_json, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (site_id, idempotency_key) DO NOTHING`,
          [siteId, key, record.statusCode, JSON.stringify(record.body), record.createdAt]
        );
      },
    },
    adapter: {
      async healthCheck() {
        await params.pool.query("SELECT 1");
        return true;
      },
      async findArticleByExternalId(externalArticleId) {
        const res = await params.pool.query(
          `SELECT * FROM ${articlesTable} WHERE external_article_id = $1 LIMIT 1`,
          [externalArticleId]
        );
        return res.rows[0] ? mapPgRow(res.rows[0]) : null;
      },
      async getArticleStatus(externalArticleId) {
        const res = await params.pool.query(
          `SELECT * FROM ${articlesTable} WHERE external_article_id = $1 LIMIT 1`,
          [externalArticleId]
        );
        return res.rows[0] ? mapPgRow(res.rows[0]) : null;
      },
      async createArticle(article) {
        const publishedUrl = `${baseUrl}${blogBase}/${article.slug}`;
        const res = await params.pool.query(
          `INSERT INTO ${articlesTable}
           (external_article_id, slug, title, excerpt, content_html, content_markdown, seo_title, seo_description, canonical_url, featured_image_url, featured_image_alt_text, categories, tags, status, published_url, published_at, scheduled_for, language, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,NOW())
           ON CONFLICT (external_article_id) DO NOTHING
           RETURNING *`,
          [
            article.externalArticleId,
            article.slug,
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
            article.status,
            publishedUrl,
            article.publishedAt ?? (article.status === "published" ? new Date().toISOString() : null),
            article.scheduledFor ?? null,
            article.language || "en",
          ]
        );
        if (res.rows[0]) return mapPgRow(res.rows[0]);
        const existing = await params.pool.query(
          `SELECT * FROM ${articlesTable} WHERE external_article_id = $1 LIMIT 1`,
          [article.externalArticleId]
        );
        return mapPgRow(existing.rows[0]!);
      },
      async updateArticle(externalArticleId, patch) {
        const existingRes = await params.pool.query(
          `SELECT * FROM ${articlesTable} WHERE external_article_id = $1 LIMIT 1`,
          [externalArticleId]
        );
        if (!existingRes.rows[0]) return null;
        const cur = mapPgRow(existingRes.rows[0]);
        const nextSlug = patch.slug ?? cur.slug;
        const nextUrl = `${baseUrl}${blogBase}/${nextSlug}`;
        const updated = await params.pool.query(
          `UPDATE ${articlesTable} SET
             slug = $2, title = $3, excerpt = $4, content_html = $5, content_markdown = $6,
             seo_title = $7, seo_description = $8, featured_image_url = $9, status = $10,
             published_url = $11, updated_at = NOW()
           WHERE external_article_id = $1
           RETURNING *`,
          [
            externalArticleId,
            nextSlug,
            patch.title ?? cur.title,
            patch.excerpt ?? cur.excerpt,
            patch.sanitizedHtml ?? cur.contentHtml,
            patch.contentMarkdown ?? cur.contentMarkdown,
            patch.seoTitle ?? cur.seoTitle,
            patch.seoDescription ?? cur.seoDescription,
            patch.storedFeaturedImageUrl !== undefined
              ? patch.storedFeaturedImageUrl
              : cur.featuredImageUrl,
            patch.status ?? cur.status,
            nextUrl,
          ]
        );
        return updated.rows[0] ? mapPgRow(updated.rows[0]) : null;
      },
      ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
    },
  };
}

/**
 * Generic adapter factory for Drizzle ORM, Sequelize, TypeORM, or custom repositories.
 */
export function createCustomDatabaseAdapter(
  implementation: ConnectorDatabaseAdapter
): ConnectorDatabaseAdapter {
  return implementation;
}
