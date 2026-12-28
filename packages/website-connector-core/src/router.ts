import crypto from "node:crypto";
import {
  GWA_BASE_PATH,
  GWA_CURRENT_SDK_VERSION,
  GWA_PROTOCOL_VERSION,
  gwaArticlePatchRequestSchema,
  gwaArticleUpsertRequestSchema,
  type GwaArticleResult,
  type GwaCapabilities,
  type GwaHealthResponse,
} from "@growwithai/website-connector-protocol";
import { ConnectorAuthError, verifyGwaRequest } from "./auth.js";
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
  const v1Idx = normalized.indexOf(GWA_BASE_PATH);
  if (v1Idx !== -1) {
    const sub = normalized.slice(v1Idx + GWA_BASE_PATH.length);
    return sub || "/";
  }
  return normalized;
}

export class GrowWithAiConnectorRouter {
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

    let authResult: Awaited<ReturnType<typeof verifyGwaRequest>>;
    try {
      authResult = await verifyGwaRequest({
        method,
        path: req.path,
        headers: req.headers,
        rawBody: req.rawBody,
        protocol: req.protocol,
        credentials: this.config.credentials,
        nonceStore: this.config.nonceStore,
        rateLimiter: this.config.rateLimiter,
        requireHttps: this.config.requireHttps,
        allowEphemeralNonceStore: this.config.allowEphemeralNonceStore,
        nowSec: this.config.nowSec?.(),
        maxSkewSeconds: this.config.maxTimestampSkewSeconds,
        maxBodyBytes: this.config.maxBodyBytes,
      });
    } catch (err) {
      if (err instanceof ConnectorAuthError) {
        return errorJson(err.statusCode, err.code, err.message);
      }
      return errorJson(401, "UNAUTHORIZED", "Authentication failed.");
    }

    if (method === "GET" && (subRoute === "/health" || subRoute === "/")) {
      const dbOk = this.config.adapter.healthCheck
        ? await this.config.adapter.healthCheck().catch(() => false)
        : true;
      const health: GwaHealthResponse = {
        ok: dbOk,
        status: dbOk ? "healthy" : "error",
        connector: "growwithai-website-connector",
        connectorVersion: GWA_CURRENT_SDK_VERSION,
        protocolVersion: GWA_PROTOCOL_VERSION,
        schemaVersion: "2026-01",
        siteId: this.config.credentials.siteId,
        framework: this.config.framework || "node",
        authenticationReady: true,
        databaseAdapterReady: dbOk,
        capabilities: this.getCapabilities(),
        timestamp: new Date().toISOString(),
      };
      return jsonResponse(dbOk ? 200 : 503, health as unknown as Record<string, unknown>);
    }

    if (method === "GET" && subRoute === "/capabilities") {
      return jsonResponse(200, {
        ok: true,
        protocolVersion: GWA_PROTOCOL_VERSION,
        connectorVersion: GWA_CURRENT_SDK_VERSION,
        siteId: this.config.credentials.siteId,
        capabilities: this.getCapabilities(),
      });
    }

    if (method === "POST" && (subRoute === "/articles" || subRoute === "/test-draft")) {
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

      const articleReq = parsed.data;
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

      if (method === "PATCH") {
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

    return {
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
  }
}

export function createConnectorRouter(config: ConnectorConfig): GrowWithAiConnectorRouter {
  return new GrowWithAiConnectorRouter(config);
}
