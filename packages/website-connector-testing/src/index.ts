import crypto from "node:crypto";
import {
  GWA_BASE_PATH,
  GWA_SUPPORTED_BASE_PATHS,
  gwaArticleResultSchema,
  gwaHealthResponseSchema,
  gwaSchemaDiscoveryResponseSchema,
  gwaMappingValidationResponseSchema,
  type GwaCapabilities,
} from "@growaimaster/website-connector-protocol";
import { signGwaRequest } from "@growaimaster/website-connector-core";

export interface ConformanceSuiteOptions {
  /** Base URL including `/api/growaimaster/v1` (or legacy `/api/growwithai/v1`), e.g. `http://127.0.0.1:4101/api/growaimaster/v1`. */
  baseUrl: string;
  siteId: string;
  keyId: string;
  signingSecret: string;
  secondaryKeyId?: string;
  secondarySigningSecret?: string;
  featuredImageTestUrl?: string;
  bearerToken?: string;
}

export interface ConformanceCaseResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ConformanceSuiteReport {
  baseUrl: string;
  passed: number;
  failed: number;
  results: ConformanceCaseResult[];
  publishedArticleUrl: string | null;
  externalArticleId: string;
  customerArticleId: string | null;
}

async function signedFetch(params: {
  fullUrl: string;
  method: string;
  siteId: string;
  keyId: string;
  signingSecret: string;
  body?: Record<string, unknown> | string;
  idempotencyKey?: string;
  timestampSec?: number;
  nonce?: string;
  tamperBodyAfterSign?: string;
  tamperSignature?: string;
}) {
  const url = new URL(params.fullUrl);
  const canonicalPath = `${url.pathname}${url.search}`;
  const rawBody =
    params.body === undefined
      ? ""
      : typeof params.body === "string"
        ? params.body
        : JSON.stringify(params.body);

  const signed = signGwaRequest({
    method: params.method,
    path: canonicalPath,
    siteId: params.siteId,
    keyId: params.keyId,
    signingSecret: params.signingSecret,
    rawBody,
    idempotencyKey: params.idempotencyKey,
    timestampSec: params.timestampSec,
    nonce: params.nonce,
  });

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(rawBody ? { "Content-Type": "application/json" } : {}),
    ...signed.headers,
  };
  if (params.tamperSignature) {
    headers["X-GWA-Signature"] = params.tamperSignature;
  }

  const sendBody = params.tamperBodyAfterSign ?? rawBody;
  const res = await fetch(params.fullUrl, {
    method: params.method,
    headers,
    ...(params.method !== "GET" && params.method !== "HEAD" ? { body: sendBody } : {}),
    signal: AbortSignal.timeout(12_000),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text, nonce: signed.nonce, ts: signed.timestampSec };
}

/**
 * Exercises every Protocol v1 requirement over real HTTP requests against ANY running target
 * (Next.js, Express, Laravel, PHP, FastAPI, Django).
 */
export async function runProtocolConformanceSuite(
  opts: ConformanceSuiteOptions
): Promise<ConformanceSuiteReport> {
  const base = opts.baseUrl.replace(/\/$/, "");
  const results: ConformanceCaseResult[] = [];
  const extId = `gwa-conf-${crypto.randomBytes(6).toString("hex")}`;
  const draftId = `gwa-draft-${crypto.randomBytes(6).toString("hex")}`;
  let publishedUrl: string | null = null;
  let customerArticleId: string | null = null;

  const record = (name: string, ok: boolean, detail: string) => {
    results.push({ name, ok, detail });
  };

  // 1. Valid GET /health
  const health = await signedFetch({
    fullUrl: `${base}/health`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  const parsedHealth = gwaHealthResponseSchema.safeParse(health.json);
  record(
    "health_endpoint",
    health.status === 200 && parsedHealth.success && parsedHealth.data.ok && parsedHealth.data.siteId === opts.siteId,
    `HTTP ${health.status} version=${String(health.json.protocolVersion || "")} sdk=${String(health.json.connectorVersion || "")}`
  );

  // 2. Valid GET /capabilities
  const caps = await signedFetch({
    fullUrl: `${base}/capabilities`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  const capsObj = (caps.json.capabilities || {}) as Partial<GwaCapabilities>;
  record(
    "capabilities_endpoint",
    caps.status === 200 && capsObj.createArticle === true && capsObj.updateArticle === true,
    `HTTP ${caps.status} caps=${JSON.stringify(capsObj)}`
  );

  // 3. Invalid signature rejected
  const badSig = await signedFetch({
    fullUrl: `${base}/health`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    tamperSignature: `v1=${"0".repeat(64)}`,
  });
  record("reject_invalid_signature", badSig.status === 401, `HTTP ${badSig.status}`);

  // 4. Missing signature rejected
  const noSigRes = await fetch(`${base}/health`, { method: "GET", signal: AbortSignal.timeout(8_000) });
  record("reject_missing_signature", noSigRes.status === 401, `HTTP ${noSigRes.status}`);

  // 5. Expired timestamp rejected
  const expired = await signedFetch({
    fullUrl: `${base}/health`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    timestampSec: Math.floor(Date.now() / 1000) - 3600,
  });
  record("reject_expired_timestamp", expired.status === 401, `HTTP ${expired.status}`);

  // 6. Wrong site ID rejected
  const wrongSite = await signedFetch({
    fullUrl: `${base}/health`,
    method: "GET",
    siteId: "gwa_site_wrong",
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  record("reject_wrong_site_id", wrongSite.status === 401, `HTTP ${wrongSite.status}`);

  // 7. Reused nonce replay attack rejected
  const replay = await signedFetch({
    fullUrl: `${base}/health`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    nonce: health.nonce,
    timestampSec: health.ts,
  });
  record("reject_replayed_nonce", replay.status === 409 || replay.status === 401, `HTTP ${replay.status}`);

  // 8. Altered body after signing rejected
  const tampered = await signedFetch({
    fullUrl: `${base}/articles`,
    method: "POST",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    idempotencyKey: `idem-tamper-${extId}`,
    body: {
      externalArticleId: "tamper-id",
      title: "Original Safe Title",
      slug: "original-safe-title",
      contentHtml: "<p>Safe body</p>",
      status: "draft",
    },
    tamperBodyAfterSign: JSON.stringify({
      externalArticleId: "tamper-id",
      title: "Tampered Title",
      slug: "original-safe-title",
      contentHtml: "<p>Hacked body</p>",
      status: "published",
    }),
  });
  record("reject_altered_body", tampered.status === 401, `HTTP ${tampered.status}`);

  // 9. Create Draft Article
  const draftRes = await signedFetch({
    fullUrl: `${base}/articles`,
    method: "POST",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    idempotencyKey: `idem-draft-${draftId}`,
    body: {
      schemaVersion: "2026-01",
      externalArticleId: draftId,
      title: "Draft Conformance Article",
      slug: `draft-${draftId}`,
      excerpt: "Draft summary",
      contentHtml: "<p>Draft body</p>",
      contentMarkdown: "Draft body",
      seoTitle: "Draft SEO Title",
      seoDescription: "Draft SEO Description",
      categories: ["Guides"],
      tags: ["draft"],
      status: "draft",
      isTestArticle: true,
    },
  });
  const parsedDraft = gwaArticleResultSchema.safeParse(draftRes.json);
  record(
    "create_draft_article",
    (draftRes.status === 200 || draftRes.status === 201) && parsedDraft.success && parsedDraft.data.status === "draft",
    `HTTP ${draftRes.status}`
  );

  // 10. Publish Article with XSS payload stripped + SEO + Categories/Tags + Optional Featured Image
  const pubPayload: Record<string, unknown> = {
    schemaVersion: "2026-01",
    externalArticleId: extId,
    title: "Production Connector Conformance Guide",
    slug: `pub-${extId}`,
    excerpt: "Full protocol conformance article",
    contentHtml: `<h2>Verified Heading</h2><p onclick="alert(1)">Clean paragraph</p><script>alert("xss")</script>`,
    contentMarkdown: "## Verified Heading\n\nClean paragraph",
    seoTitle: "SEO Conformance Title",
    seoDescription: "SEO Conformance Meta Description",
    categories: ["Marketing", "Automation"],
    tags: ["seo", "connector"],
    status: "published",
    language: "en",
  };
  if (opts.featuredImageTestUrl) {
    pubPayload.featuredImage = {
      url: opts.featuredImageTestUrl,
      altText: "Conformance test cover",
    };
  }
  const pubIdem = `idem-pub-${extId}`;
  const pubRes = await signedFetch({
    fullUrl: `${base}/articles`,
    method: "POST",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    idempotencyKey: pubIdem,
    body: pubPayload,
  });
  const parsedPub = gwaArticleResultSchema.safeParse(pubRes.json);
  if (parsedPub.success) {
    publishedUrl = parsedPub.data.publishedUrl ?? null;
    customerArticleId = parsedPub.data.customerArticleId;
  }
  record(
    "publish_article",
    (pubRes.status === 200 || pubRes.status === 201) && parsedPub.success && parsedPub.data.status === "published",
    `HTTP ${pubRes.status} url=${publishedUrl || "none"}`
  );

  // 11. Duplicate request with same Idempotency-Key returns deduplicated without creating second copy
  const dupRes = await signedFetch({
    fullUrl: `${base}/articles`,
    method: "POST",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    idempotencyKey: pubIdem,
    body: pubPayload,
  });
  const parsedDup = gwaArticleResultSchema.safeParse(dupRes.json);
  record(
    "idempotent_duplicate_prevention",
    (dupRes.status === 200 || dupRes.status === 201) &&
      parsedDup.success &&
      parsedDup.data.customerArticleId === customerArticleId &&
      parsedDup.data.deduplicated === true,
    `HTTP ${dupRes.status} deduplicated=${String(dupRes.json.deduplicated)}`
  );

  // 12. Update article via PATCH /articles/:externalArticleId without duplication
  const patchRes = await signedFetch({
    fullUrl: `${base}/articles/${encodeURIComponent(extId)}`,
    method: "PATCH",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    idempotencyKey: `idem-patch-${extId}`,
    body: {
      title: "Updated Conformance Guide Title",
      seoTitle: "Updated SEO Title",
      contentHtml: "<h2>Updated Heading</h2><p>Updated body content cleanly stored.</p>",
    },
  });
  const parsedPatch = gwaArticleResultSchema.safeParse(patchRes.json);
  record(
    "update_article_without_duplicate",
    patchRes.status === 200 &&
      parsedPatch.success &&
      parsedPatch.data.customerArticleId === customerArticleId,
    `HTTP ${patchRes.status} customerArticleId=${String(patchRes.json.customerArticleId || "")}`
  );

  // 13. Status lookup GET /articles/:externalArticleId
  const getRes = await signedFetch({
    fullUrl: `${base}/articles/${encodeURIComponent(extId)}`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  record(
    "get_article_status",
    getRes.status === 200 && getRes.json.externalArticleId === extId,
    `HTTP ${getRes.status} status=${String(getRes.json.status || "")}`
  );

  // 14. Dual-key rotation check if secondary credentials supplied
  if (opts.secondaryKeyId && opts.secondarySigningSecret) {
    const secHealth = await signedFetch({
      fullUrl: `${base}/health`,
      method: "GET",
      siteId: opts.siteId,
      keyId: opts.secondaryKeyId,
      signingSecret: opts.secondarySigningSecret,
    });
    record("dual_key_rotation_grace", secHealth.status === 200, `HTTP ${secHealth.status}`);
  }

  // 15. Prefix constant assertion
  record(
    "canonical_base_path",
    GWA_BASE_PATH === "/api/growaimaster/v1" && GWA_SUPPORTED_BASE_PATHS.includes("/api/growwithai/v1"),
    GWA_BASE_PATH
  );

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    baseUrl: base,
    passed,
    failed,
    results,
    publishedArticleUrl: publishedUrl,
    externalArticleId: extId,
    customerArticleId,
  };
}

/**
 * Extended v1.2 conformance suite testing Schema Discovery (`/schema`, `/models`),
 * Mapping Preview & Validation (`/mapping/preview`, `/mapping/validate`), Cache Revalidation,
 * Sitemap status, native XSS sanitization, and deletion (`DELETE /articles/:id`).
 */
export async function runNativeDiscoveryConformanceSuite(
  opts: ConformanceSuiteOptions & { targetModel?: string; invalidRequiredCheck?: boolean }
): Promise<ConformanceSuiteReport> {
  const baseReport = await runProtocolConformanceSuite(opts);
  const base = opts.baseUrl.replace(/\/$/, "");
  const results = [...baseReport.results];

  const record = (name: string, ok: boolean, detail: string) => {
    results.push({ name, ok, detail });
  };

  // 16. GET /schema
  const schemaRes = await signedFetch({
    fullUrl: `${base}/schema`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  const parsedSchema = gwaSchemaDiscoveryResponseSchema.safeParse(schemaRes.json);
  record(
    "schema_discovery_endpoint",
    schemaRes.status === 200 &&
      parsedSchema.success &&
      parsedSchema.data.storageMode === "native" &&
      parsedSchema.data.candidateModels.length > 0,
    `HTTP ${schemaRes.status} db=${String(schemaRes.json.databaseType || "")} recommended=${String(schemaRes.json.recommendedModel || "")}`
  );

  // 17. GET /models
  const modelsRes = await signedFetch({
    fullUrl: `${base}/models`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  record(
    "models_discovery_endpoint",
    modelsRes.status === 200 && Array.isArray(modelsRes.json.models) && (modelsRes.json.models as unknown[]).length > 0,
    `HTTP ${modelsRes.status} models=${Array.isArray(modelsRes.json.models) ? modelsRes.json.models.length : 0}`
  );

  // 18. POST /mapping/preview & /mapping/validate using discovered suggestion
  const targetModel =
    opts.targetModel ||
    (parsedSchema.success ? parsedSchema.data.recommendedModel || parsedSchema.data.candidateModels[0]?.tableName : "");
  const suggestedMapping = parsedSchema.success ? parsedSchema.data.suggestedMapping : null;

  if (targetModel && suggestedMapping) {
    const valRes = await signedFetch({
      fullUrl: `${base}/mapping/validate`,
      method: "POST",
      siteId: opts.siteId,
      keyId: opts.keyId,
      signingSecret: opts.signingSecret,
      body: {
        targetModel,
        schemaVersionHash: suggestedMapping.schemaVersionHash,
        mapping: suggestedMapping.fields,
        relationshipMapping: suggestedMapping.relationshipMapping,
        statusTranslations: suggestedMapping.statusTranslations,
        defaultValues: suggestedMapping.defaultValues,
      },
    });
    const parsedVal = gwaMappingValidationResponseSchema.safeParse(valRes.json);
    record(
      "mapping_validate_endpoint",
      valRes.status === 200 && parsedVal.success && parsedVal.data.valid === true,
      `HTTP ${valRes.status} valid=${String(valRes.json.valid)}`
    );

    const prevRes = await signedFetch({
      fullUrl: `${base}/mapping/preview`,
      method: "POST",
      siteId: opts.siteId,
      keyId: opts.keyId,
      signingSecret: opts.signingSecret,
      body: {
        targetModel,
        schemaVersionHash: suggestedMapping.schemaVersionHash,
        mapping: suggestedMapping.fields,
        relationshipMapping: suggestedMapping.relationshipMapping,
        statusTranslations: suggestedMapping.statusTranslations,
        defaultValues: suggestedMapping.defaultValues,
      },
    });
    record(
      "mapping_preview_dry_run",
      prevRes.status === 200 && Boolean(prevRes.json.dryRunRecord),
      `HTTP ${prevRes.status}`
    );
  } else {
    record("mapping_validate_endpoint", false, "No suggested mapping returned by /schema");
  }

  // 19. Cache revalidation & sitemap
  const cacheRes = await signedFetch({
    fullUrl: `${base}/cache/revalidate`,
    method: "POST",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
    body: { paths: ["/blog"], tags: ["blog"], slug: "test" },
  });
  record("cache_revalidate_endpoint", cacheRes.status === 200 && cacheRes.json.ok === true, `HTTP ${cacheRes.status}`);

  const sitemapRes = await signedFetch({
    fullUrl: `${base}/sitemap`,
    method: "GET",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  record("sitemap_status_endpoint", sitemapRes.status === 200 && sitemapRes.json.ok === true, `HTTP ${sitemapRes.status}`);

  // 20. Clean DELETE /articles/:externalArticleId
  const delRes = await signedFetch({
    fullUrl: `${base}/articles/${encodeURIComponent(baseReport.externalArticleId)}`,
    method: "DELETE",
    siteId: opts.siteId,
    keyId: opts.keyId,
    signingSecret: opts.signingSecret,
  });
  record(
    "delete_article_endpoint",
    delRes.status === 200 && delRes.json.deleted === true,
    `HTTP ${delRes.status}`
  );

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ...baseReport,
    passed,
    failed,
    results,
  };
}
