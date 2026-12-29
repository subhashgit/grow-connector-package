import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  GWA_CONNECTOR_NAME,
  GWA_CURRENT_SDK_VERSION,
  GWA_PROTOCOL_VERSION,
  GWA_SUPPORTED_BASE_PATHS,
  gwaArticlePatchRequestSchema,
  gwaArticleUpsertRequestSchema,
  type GwaArticleResult,
  type GwaCapabilities,
  type GwaHealthResponse,
} from "@growaimaster/website-connector-protocol";
import { ConnectorAuthError, InMemoryNonceStore, verifyGwaRequest } from "./auth.js";
import { ConnectorMediaError, downloadSafeFeaturedImage } from "./media.js";
import { sanitizeArticleHtml, sanitizeSlug } from "./sanitize.js";
import type {
  ConnectorConfig,
  NormalizedHttpRequest,
  NormalizedHttpResponse,
} from "./types.js";

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): NormalizedHttpResponse {
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-GWA-Protocol-Version": GWA_PROTOCOL_VERSION,
      "X-GWA-SDK-Version": GWA_CURRENT_SDK_VERSION,
      ...extraHeaders,
    },
    body,
  };
}

function errorJson(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>
): NormalizedHttpResponse {
  return jsonResponse(status, {
    ok: false,
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  });
}

function extractSubRoute(rawPath: string): string {
  const pathOnly = rawPath.split("?")[0] || "/";
  const normalized = pathOnly !== "/" ? pathOnly.replace(/\/+$/, "") : "/";
  for (const prefix of GWA_SUPPORTED_BASE_PATHS) {
    const idx = normalized.indexOf(prefix);
    if (idx !== -1) {
      const sub = normalized.slice(idx + prefix.length);
      return sub || "/";
    }
  }
  return normalized;
}

const sharedFallbackNonceStore = new InMemoryNonceStore();

export class GrowAImasterConnectorRouter {
  private readonly inFlightIdemp = new Map<string, Promise<NormalizedHttpResponse>>();

  constructor(private readonly config: ConnectorConfig) {}

  public getCapabilities(): GwaCapabilities {
    const custom = this.config.adapter.listCapabilities?.() || {};
    return {
      createArticle: custom.createArticle ?? true,
      updateArticle: custom.updateArticle ?? true,
      drafts: custom.drafts ?? true,
      publish: custom.publish ?? true,
      featuredImageUpload:
        custom.featuredImageUpload ?? Boolean(this.config.adapter.storeFeaturedImage),
      seoMetadata: custom.seoMetadata ?? true,
      categories: custom.categories ?? true,
      tags: custom.tags ?? true,
      statusLookup: custom.statusLookup ?? true,
      asyncProcessing: custom.asyncProcessing ?? Boolean(this.config.asyncMode),
      nativeScheduling: custom.nativeScheduling ?? false,
    };
  }

  public async handle(req: NormalizedHttpRequest): Promise<NormalizedHttpResponse> {
    const method = req.method.trim().toUpperCase();
    const rawStr = typeof req.rawBody === "string" ? req.rawBody : req.rawBody.toString("utf8");
    const subRoute = extractSubRoute(req.path);

    // Public safe raster image serving when configured (`GET /api/growwithai/v1/media/:filename`)
    const mediaMatch = subRoute.match(/^\/media\/([a-z0-9][a-z0-9._-]{0,140}\.(png|jpe?g|webp))$/i);
    if (method === "GET" && mediaMatch && this.config.mediaPublicServeDir) {
      const safeName = path.basename(mediaMatch[1]);
      const baseDir = path.resolve(this.config.mediaPublicServeDir);
      const targetPath = path.resolve(baseDir, safeName);
      if (targetPath.startsWith(baseDir + path.sep) && fs.existsSync(targetPath)) {
        const ext = (mediaMatch[2] || "png").toLowerCase();
        const mime =
          ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
        const buf = fs.readFileSync(targetPath);
        return {
          status: 200,
          headers: {
            "Content-Type": mime,
            "Content-Length": String(buf.byteLength),
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
            "X-GWA-Protocol-Version": GWA_PROTOCOL_VERSION,
            "X-GWA-SDK-Version": GWA_CURRENT_SDK_VERSION,
          },
          body: {},
          binaryBody: buf,
        };
      }
      return errorJson(404, "MEDIA_NOT_FOUND", "Featured image file not found.");
    }

    let authResult: Awaited<ReturnType<typeof verifyGwaRequest>>;
    try {
      const resolvedNonceStore =
        this.config.nonceStore ||
        (typeof (this.config.adapter as unknown as { reserveNonce?: unknown }).reserveNonce === "function"
          ? (this.config.adapter as unknown as NonNullable<ConnectorConfig["nonceStore"]>)
          : sharedFallbackNonceStore);

      authResult = await verifyGwaRequest({
        method,
        path: req.path,
        headers: req.headers,
        rawBody: req.rawBody,
        protocol: req.protocol,
        credentials: this.config.credentials,
        nonceStore: resolvedNonceStore,
        rateLimiter: this.config.rateLimiter,
        requireHttps: this.config.requireHttps,
        allowEphemeralNonceStore: this.config.allowEphemeralNonceStore,
        nowSec: this.config.nowSec?.(),
        maxSkewSeconds: this.config.maxTimestampSkewSeconds,
        maxBodyBytes: this.config.maxBodyBytes,
      });
    } catch (err) {
      if (err instanceof ConnectorAuthError) {
        if (err.code === "CREDENTIALS_NOT_CONFIGURED") {
          return jsonResponse(503, {
            ok: false,
            status: "unconfigured",
            connector: GWA_CONNECTOR_NAME,
            connectorVersion: GWA_CURRENT_SDK_VERSION,
            protocolVersion: GWA_PROTOCOL_VERSION,
            authenticationReady: false,
            error: {
              code: err.code,
              message: err.message,
            },
          });
        }
        return errorJson(err.statusCode, err.code, err.message);
      }
      return errorJson(401, "UNAUTHORIZED", "Authentication failed.");
    }

    if (method === "GET" && (subRoute === "/health" || subRoute === "/")) {
      const dbOk = this.config.adapter.healthCheck
        ? await this.config.adapter.healthCheck().catch(() => false)
        : true;
      const adapterMeta = this.config.adapter;
      const inferredStorageMode =
        adapterMeta.storageMode ||
        this.config.storageMode ||
        (adapterMeta.discoverSchema ? "native" : "connector_fallback");
      const health: GwaHealthResponse & Record<string, unknown> = {
        ok: dbOk,
        status: dbOk ? "healthy" : "error",
        connector: GWA_CONNECTOR_NAME,
        connectorVersion: GWA_CURRENT_SDK_VERSION,
        protocolVersion: GWA_PROTOCOL_VERSION,
        schemaVersion: "2026-01",
        siteId: this.config.credentials.siteId,
        framework: this.config.framework || "node",
        authenticationReady: true,
        databaseAdapterReady: dbOk,
        storageMode: inferredStorageMode,
        databaseType: adapterMeta.databaseType || "unknown",
        ormAdapter: adapterMeta.ormAdapter || null,
        capabilities: {
          ...this.getCapabilities(),
          schemaDiscovery: Boolean(adapterMeta.discoverSchema),
          nativeMapping: Boolean(adapterMeta.validateMapping),
          cacheRevalidation: Boolean(this.config.cacheRevalidator || adapterMeta.revalidateCache),
          sitemapUpdate: Boolean(this.config.sitemapHandler?.update || adapterMeta.updateSitemap),
        } as GwaCapabilities,
        timestamp: new Date().toISOString(),
      };
      return jsonResponse(dbOk ? 200 : 503, health);
    }

    if (method === "GET" && subRoute === "/capabilities") {
      const adapterMeta = this.config.adapter;
      const inferredStorageMode =
        adapterMeta.storageMode ||
        this.config.storageMode ||
        (adapterMeta.discoverSchema ? "native" : "connector_fallback");
      return jsonResponse(200, {
        ok: true,
        protocolVersion: GWA_PROTOCOL_VERSION,
        connectorVersion: GWA_CURRENT_SDK_VERSION,
        siteId: this.config.credentials.siteId,
        storageMode: inferredStorageMode,
        databaseType: adapterMeta.databaseType || "unknown",
        ormAdapter: adapterMeta.ormAdapter || null,
        capabilities: {
          ...this.getCapabilities(),
          schemaDiscovery: Boolean(adapterMeta.discoverSchema),
          nativeMapping: Boolean(adapterMeta.validateMapping),
          cacheRevalidation: Boolean(this.config.cacheRevalidator || adapterMeta.revalidateCache),
          sitemapUpdate: Boolean(this.config.sitemapHandler?.update || adapterMeta.updateSitemap),
        },
      });
    }

    if (method === "GET" && (subRoute === "/schema" || subRoute === "/models")) {
      if (!this.config.adapter.discoverSchema) {
        return jsonResponse(200, {
          ok: true,
          storageMode: this.config.storageMode || "connector_fallback",
          databaseType: this.config.adapter.databaseType || "unknown",
          ormAdapter: this.config.adapter.ormAdapter || null,
          schemaVersionHash: "fallback_static",
          candidateModels: [],
          recommendedModel: null,
          suggestedMapping: null,
          discoveredAt: new Date().toISOString(),
        });
      }
      const schemaRes = await this.config.adapter.discoverSchema();
      if (subRoute === "/models") {
        return jsonResponse(200, {
          ok: true,
          storageMode: schemaRes.storageMode,
          databaseType: schemaRes.databaseType,
          ormAdapter: schemaRes.ormAdapter ?? null,
          schemaVersionHash: schemaRes.schemaVersionHash,
          recommendedModel: schemaRes.recommendedModel ?? null,
          models: schemaRes.candidateModels.map((m) => ({
            name: m.name,
            tableName: m.tableName,
            confidenceScore: m.confidenceScore,
            matchedSignals: m.matchedSignals,
            fieldCount: m.fields.length,
            relationshipCount: m.relationships.length,
          })),
        });
      }
      return jsonResponse(200, schemaRes as unknown as Record<string, unknown>);
    }

    if (method === "POST" && (subRoute === "/mapping/validate" || subRoute === "/mapping/preview")) {
      let jsonBody: unknown;
      try {
        jsonBody = rawStr ? JSON.parse(rawStr) : {};
      } catch {
        return errorJson(400, "INVALID_JSON", "Request body must be valid JSON.");
      }
      const fn =
        subRoute === "/mapping/preview"
          ? this.config.adapter.previewMapping || this.config.adapter.validateMapping
          : this.config.adapter.validateMapping;
      if (!fn) {
        return errorJson(501, "SCHEMA_DISCOVERY_NOT_SUPPORTED", "This connector adapter does not support native mapping validation.");
      }
      const reqObj = jsonBody as import("@growaimaster/website-connector-protocol").GwaMappingValidationRequest;
      if (!reqObj || typeof reqObj.targetModel !== "string" || !reqObj.mapping) {
        return errorJson(400, "VALIDATION_ERROR", "targetModel and mapping are required.");
      }
      const report = await fn(reqObj);
      return jsonResponse(report.valid ? 200 : 422, report as unknown as Record<string, unknown>);
    }

    if (method === "POST" && subRoute === "/cache/revalidate") {
      let jsonBody: Record<string, unknown> = {};
      try {
        jsonBody = rawStr ? (JSON.parse(rawStr) as Record<string, unknown>) : {};
      } catch {
        return errorJson(400, "INVALID_JSON", "Request body must be valid JSON.");
      }
      const reqData = {
        paths: Array.isArray(jsonBody.paths) ? jsonBody.paths.map(String) : [],
        tags: Array.isArray(jsonBody.tags) ? jsonBody.tags.map(String) : [],
        slug: typeof jsonBody.slug === "string" ? jsonBody.slug : undefined,
      };
      if (this.config.adapter.revalidateCache) {
        const out = await this.config.adapter.revalidateCache(reqData);
        return jsonResponse(out.ok ? 200 : 500, out as unknown as Record<string, unknown>);
      }
      if (this.config.cacheRevalidator) {
        const out = await this.config.cacheRevalidator(reqData);
        return jsonResponse(200, {
          ok: true,
          revalidatedPaths: out.revalidatedPaths ?? reqData.paths,
          revalidatedTags: out.revalidatedTags ?? reqData.tags,
          message: out.message || "Cache revalidation executed.",
        });
      }
      return jsonResponse(200, {
        ok: true,
        revalidatedPaths: [],
        revalidatedTags: [],
        message: "No custom cache revalidator configured on target application; dynamic DB reads apply immediately.",
      });
    }

    if ((method === "GET" || method === "POST") && (subRoute === "/sitemap" || subRoute === "/sitemap/status")) {
      if (method === "GET") {
        if (this.config.adapter.getSitemapStatus) {
          const st = await this.config.adapter.getSitemapStatus();
          return jsonResponse(200, st as unknown as Record<string, unknown>);
        }
        if (this.config.sitemapHandler?.getStatus) {
          const st = await this.config.sitemapHandler.getStatus();
          return jsonResponse(200, st as unknown as Record<string, unknown>);
        }
        return jsonResponse(200, {
          ok: true,
          supported: false,
          sitemapUrl: this.config.siteUrl ? `${this.config.siteUrl.replace(/\/$/, "")}/sitemap.xml` : null,
          lastUpdatedAt: null,
        });
      }
      let jsonBody: Record<string, unknown> = {};
      try {
        jsonBody = rawStr ? (JSON.parse(rawStr) as Record<string, unknown>) : {};
      } catch {
        return errorJson(400, "INVALID_JSON", "Request body must be valid JSON.");
      }
      const entry = {
        url: String(jsonBody.url || ""),
        slug: String(jsonBody.slug || ""),
        lastModified: typeof jsonBody.lastModified === "string" ? jsonBody.lastModified : new Date().toISOString(),
        action: (jsonBody.action === "delete" ? "delete" : "upsert") as "upsert" | "delete",
      };
      if (this.config.adapter.updateSitemap) {
        const st = await this.config.adapter.updateSitemap(entry);
        return jsonResponse(200, st as unknown as Record<string, unknown>);
      }
      if (this.config.sitemapHandler?.update) {
        const st = await this.config.sitemapHandler.update(entry);
        return jsonResponse(200, st as unknown as Record<string, unknown>);
      }
      return jsonResponse(200, {
        ok: true,
        supported: false,
        sitemapUrl: this.config.siteUrl ? `${this.config.siteUrl.replace(/\/$/, "")}/sitemap.xml` : null,
        lastUpdatedAt: entry.lastModified,
      });
    }

    if (method === "POST" && (subRoute === "/articles" || subRoute === "/test-draft")) {
      if (
        this.config.storageMode === "native" &&
        !this.config.allowConnectorFallback &&
        !this.config.adapter.discoverSchema
      ) {
        return errorJson(
          409,
          "NATIVE_SCHEMA_NOT_CONFIGURED",
          "Connector is configured for Native Database mode, but no native database schema adapter is attached. Refusing to write into an isolated fallback table."
        );
      }
      let jsonBody: unknown;
      try {
        jsonBody = rawStr ? JSON.parse(rawStr) : {};
      } catch {
        return errorJson(400, "INVALID_JSON", "Request body must be valid JSON.");
      }

      const parsed = gwaArticleUpsertRequestSchema.safeParse(jsonBody);
      if (!parsed.success) {
        return errorJson(400, "VALIDATION_ERROR", "Article payload failed Protocol v1 validation.", {
          issues: parsed.error.issues.slice(0, 6),
        });
      }

      const rawNativeMapping =
        jsonBody && typeof jsonBody === "object" && "nativeMapping" in jsonBody
          ? (jsonBody as { nativeMapping?: unknown }).nativeMapping
          : undefined;
      const articleReq = parsed.data as ReturnType<typeof gwaArticleUpsertRequestSchema.parse> & {
        nativeMapping?: unknown;
      };
      if (rawNativeMapping !== undefined) {
        articleReq.nativeMapping = rawNativeMapping;
      }
      if (subRoute === "/test-draft") {
        articleReq.status = "draft";
        articleReq.isTestArticle = true;
      }

      const idemKey =
        authResult.idempotencyKey || `ext:${articleReq.externalArticleId}:${articleReq.status}`;
      const siteId = authResult.siteId;

      if (this.config.idempotencyStore) {
        const cached = await this.config.idempotencyStore.getIdempotencyRecord(siteId, idemKey);
        if (cached) {
          return jsonResponse(cached.statusCode, { ...cached.body, deduplicated: true });
        }
      }

      const flightKey = `${siteId}:${idemKey}`;
      const existingFlight = this.inFlightIdemp.get(flightKey);
      if (existingFlight) {
        return existingFlight;
      }

      const workPromise = (async (): Promise<NormalizedHttpResponse> => {
        try {
          const existingArticle = await this.config.adapter.findArticleByExternalId(
            articleReq.externalArticleId
          );
          if (existingArticle) {
            const dupBody: GwaArticleResult = {
              ok: true,
              externalArticleId: existingArticle.externalArticleId,
              customerArticleId: existingArticle.customerArticleId,
              slug: existingArticle.slug,
              status: existingArticle.status,
              publishedUrl: existingArticle.publishedUrl,
              featuredImageUrl: existingArticle.featuredImageUrl,
              unsupportedFields: existingArticle.unsupportedFields || [],
              updatedAt: existingArticle.updatedAt,
              deduplicated: true,
            };
            const bodyRec = dupBody as unknown as Record<string, unknown>;
            if (this.config.idempotencyStore) {
              await this.config.idempotencyStore.saveIdempotencyRecord(siteId, idemKey, {
                statusCode: 200,
                body: bodyRec,
                createdAt: new Date().toISOString(),
              });
            }
            return jsonResponse(200, bodyRec);
          }

          if (this.config.asyncMode && this.config.operationStore && !articleReq.isTestArticle) {
            const operationId = `op_${crypto.randomBytes(10).toString("hex")}`;
            const nowIso = new Date().toISOString();
            await this.config.operationStore.saveOperation({
              ok: true,
              operationId,
              status: "processing",
              result: null,
              error: null,
              updatedAt: nowIso,
            });
            queueMicrotask(() => {
              void this.processCreateArticle(articleReq).then(
                async (res) => {
                  await this.config.operationStore?.saveOperation({
                    ok: true,
                    operationId,
                    status: "completed",
                    result: res,
                    error: null,
                    updatedAt: new Date().toISOString(),
                  });
                },
                async (err) => {
                  await this.config.operationStore?.saveOperation({
                    ok: false,
                    operationId,
                    status: "failed",
                    result: null,
                    error: {
                      code: err instanceof ConnectorMediaError ? err.code : "CREATE_FAILED",
                      message: err instanceof Error ? err.message : "Async publish failed",
                    },
                    updatedAt: new Date().toISOString(),
                  });
                }
              );
            });
            return jsonResponse(202, {
              ok: true,
              externalArticleId: articleReq.externalArticleId,
              customerArticleId: `pending_${operationId}`,
              slug: sanitizeSlug(articleReq.slug || articleReq.title),
              status: "processing",
              publishedUrl: null,
              featuredImageUrl: null,
              unsupportedFields: [],
              updatedAt: nowIso,
              deduplicated: false,
              operationId,
            });
          }

          const created = await this.processCreateArticle(articleReq);
          const bodyRec = created as unknown as Record<string, unknown>;
          if (this.config.idempotencyStore) {
            await this.config.idempotencyStore.saveIdempotencyRecord(siteId, idemKey, {
              statusCode: 201,
              body: bodyRec,
              createdAt: new Date().toISOString(),
            });
          }
          return jsonResponse(201, bodyRec);
        } catch (err) {
          if (err instanceof ConnectorMediaError) {
            return errorJson(err.statusCode, err.code, err.message);
          }
          if (err instanceof Error && "statusCode" in err && "code" in err) {
            const ne = err as Error & { statusCode: number; code: string; details?: Record<string, unknown> };
            return errorJson(ne.statusCode, ne.code, ne.message, ne.details);
          }
          return errorJson(
            500,
            "ARTICLE_CREATE_FAILED",
            err instanceof Error ? err.message : "Failed to persist article."
          );
        } finally {
          this.inFlightIdemp.delete(flightKey);
        }
      })();

      this.inFlightIdemp.set(flightKey, workPromise);
      return workPromise;
    }

    const articleMatch = subRoute.match(/^\/articles\/([^/]+)$/);
    if (articleMatch) {
      const externalArticleId = decodeURIComponent(articleMatch[1]);

      if (method === "GET") {
        const record = await this.config.adapter.getArticleStatus(externalArticleId);
        if (!record) {
          return errorJson(404, "ARTICLE_NOT_FOUND", `Article "${externalArticleId}" was not found.`);
        }
        const out: GwaArticleResult = {
          ok: true,
          externalArticleId: record.externalArticleId,
          customerArticleId: record.customerArticleId,
          slug: record.slug,
          status: record.status,
          publishedUrl: record.publishedUrl,
          featuredImageUrl: record.featuredImageUrl,
          unsupportedFields: record.unsupportedFields || [],
          updatedAt: record.updatedAt,
          deduplicated: false,
        };
        return jsonResponse(200, out as unknown as Record<string, unknown>);
      }

      if (method === "PATCH" || method === "PUT") {
        let jsonBody: unknown;
        try {
          jsonBody = rawStr ? JSON.parse(rawStr) : {};
        } catch {
          return errorJson(400, "INVALID_JSON", "Patch body must be valid JSON.");
        }
        const parsed = gwaArticlePatchRequestSchema.safeParse(jsonBody);
        if (!parsed.success) {
          return errorJson(400, "VALIDATION_ERROR", "Article patch payload failed validation.", {
            issues: parsed.error.issues.slice(0, 6),
          });
        }
        const patch = parsed.data;
        try {
          let storedFeaturedImageUrl: string | null | undefined = undefined;
          if (patch.featuredImage?.url) {
            const downloaded = await downloadSafeFeaturedImage({
              url: patch.featuredImage.url,
              maxBytes: this.config.maxFeaturedImageBytes,
              skipSsrfInTests: this.config.skipMediaFetchSsrfInTests,
              customFetcher: this.config.customMediaFetcher,
            });
            if (this.config.adapter.storeFeaturedImage) {
              const stored = await this.config.adapter.storeFeaturedImage({
                externalArticleId,
                slug: sanitizeSlug(patch.slug || externalArticleId),
                sourceUrl: patch.featuredImage.url,
                buffer: downloaded.buffer,
                mimeType: downloaded.mimeType,
                filename: `${sanitizeSlug(patch.slug || externalArticleId)}.${downloaded.extension}`,
                altText: patch.featuredImage.altText || "",
              });
              storedFeaturedImageUrl = stored.url;
            } else {
              storedFeaturedImageUrl = patch.featuredImage.url;
            }
          }

          const updated = await this.config.adapter.updateArticle(externalArticleId, {
            ...patch,
            ...(patch.contentHtml ? { sanitizedHtml: sanitizeArticleHtml(patch.contentHtml) } : {}),
            ...(storedFeaturedImageUrl !== undefined ? { storedFeaturedImageUrl } : {}),
          });
          if (!updated) {
            return errorJson(404, "ARTICLE_NOT_FOUND", `Article "${externalArticleId}" was not found for update.`);
          }
          const out: GwaArticleResult = {
            ok: true,
            externalArticleId: updated.externalArticleId,
            customerArticleId: updated.customerArticleId,
            slug: updated.slug,
            status: updated.status,
            publishedUrl: updated.publishedUrl,
            featuredImageUrl: updated.featuredImageUrl,
            unsupportedFields: updated.unsupportedFields || [],
            updatedAt: updated.updatedAt,
            deduplicated: false,
          };
          if (out.status === "published") {
            await this.bestEffortRevalidatePublishedPaths(out.slug);
          }
          return jsonResponse(200, out as unknown as Record<string, unknown>);
        } catch (err) {
          if (err instanceof ConnectorMediaError) {
            return errorJson(err.statusCode, err.code, err.message);
          }
          return errorJson(
            500,
            "ARTICLE_UPDATE_FAILED",
            err instanceof Error ? err.message : "Failed to update article."
          );
        }
      }

      if (method === "DELETE") {
        if (!this.config.adapter.deleteArticle) {
          return errorJson(501, "NOT_SUPPORTED", "Article deletion is not implemented by this database adapter.");
        }
        const deleted = await this.config.adapter.deleteArticle(externalArticleId);
        if (!deleted) {
          return errorJson(404, "ARTICLE_NOT_FOUND", `Article "${externalArticleId}" was not found.`);
        }
        return jsonResponse(200, { ok: true, externalArticleId, deleted: true });
      }
    }

    const opMatch = subRoute.match(/^\/operations\/([^/]+)$/);
    if (method === "GET" && opMatch) {
      const opId = decodeURIComponent(opMatch[1]);
      if (!this.config.operationStore) {
        return errorJson(404, "OPERATION_NOT_FOUND", "Asynchronous operations are not enabled.");
      }
      const op = await this.config.operationStore.getOperation(opId);
      if (!op) {
        return errorJson(404, "OPERATION_NOT_FOUND", `Operation "${opId}" not found.`);
      }
      return jsonResponse(200, op as unknown as Record<string, unknown>);
    }

    return errorJson(404, "NOT_FOUND", `Unsupported Protocol v1 route: ${method} ${subRoute}`);
  }

  private async processCreateArticle(
    articleReq: ReturnType<typeof gwaArticleUpsertRequestSchema.parse>
  ): Promise<GwaArticleResult> {
    const safeSlug = sanitizeSlug(articleReq.slug || articleReq.title);
    const sanitizedHtml = sanitizeArticleHtml(articleReq.contentHtml);
    let storedFeaturedImageUrl: string | null = null;
    const unsupportedFields: string[] = [];

    if (articleReq.featuredImage?.url) {
      const downloaded = await downloadSafeFeaturedImage({
        url: articleReq.featuredImage.url,
        maxBytes: this.config.maxFeaturedImageBytes,
        skipSsrfInTests: this.config.skipMediaFetchSsrfInTests,
        customFetcher: this.config.customMediaFetcher,
      });
      if (this.config.adapter.storeFeaturedImage) {
        const stored = await this.config.adapter.storeFeaturedImage({
          externalArticleId: articleReq.externalArticleId,
          slug: safeSlug,
          sourceUrl: articleReq.featuredImage.url,
          buffer: downloaded.buffer,
          mimeType: downloaded.mimeType,
          filename: `${safeSlug}.${downloaded.extension}`,
          altText: articleReq.featuredImage.altText || articleReq.title,
        });
        storedFeaturedImageUrl = stored.url;
      } else {
        storedFeaturedImageUrl = articleReq.featuredImage.url;
        unsupportedFields.push("featuredImageUpload");
      }
    }

    const caps = this.getCapabilities();
    if (!caps.seoMetadata && (articleReq.seoTitle || articleReq.seoDescription)) {
      unsupportedFields.push("seoMetadata");
    }
    if (!caps.categories && articleReq.categories.length > 0) {
      unsupportedFields.push("categories");
    }
    if (!caps.tags && articleReq.tags.length > 0) {
      unsupportedFields.push("tags");
    }

    const created = await this.config.adapter.createArticle({
      ...articleReq,
      slug: safeSlug,
      sanitizedHtml,
      storedFeaturedImageUrl,
    });

    const result: GwaArticleResult = {
      ok: true,
      externalArticleId: created.externalArticleId,
      customerArticleId: created.customerArticleId,
      slug: created.slug,
      status: created.status,
      publishedUrl: created.publishedUrl,
      featuredImageUrl: created.featuredImageUrl ?? storedFeaturedImageUrl,
      unsupportedFields: Array.from(new Set([...unsupportedFields, ...(created.unsupportedFields || [])])),
      updatedAt: created.updatedAt,
      deduplicated: false,
    };
    if (result.status === "published" && !articleReq.isTestArticle) {
      await this.bestEffortRevalidatePublishedPaths(result.slug);
    }
    return result;
  }

  private async bestEffortRevalidatePublishedPaths(slug: string): Promise<void> {
    const baseBlog = `/${(this.config.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
    const paths = Array.from(new Set([baseBlog, `${baseBlog}/${slug}`, "/sitemap.xml"]));
    const req = { paths, tags: ["blog", "posts", `post:${slug}`], slug };
    try {
      if (this.config.adapter.revalidateCache) {
        await this.config.adapter.revalidateCache(req);
      } else if (this.config.cacheRevalidator) {
        await this.config.cacheRevalidator(req);
      }
    } catch {
      // Best-effort cache invalidation must not fail article persistence
    }
  }
}

export { GrowAImasterConnectorRouter as GrowWithAiConnectorRouter };

export function createConnectorRouter(config: ConnectorConfig): GrowAImasterConnectorRouter {
  return new GrowAImasterConnectorRouter(config);
}
