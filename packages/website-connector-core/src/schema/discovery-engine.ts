import crypto from "node:crypto";
import type {
  GwaFieldMappingEntry,
  GwaMappingValidationResponse,
  GwaRelationshipMapping,
  GwaSchemaField,
  GwaSchemaModel,
} from "@growaimaster/website-connector-protocol";
import { sanitizeArticleHtml, sanitizeSlug } from "../sanitize.js";

const SYSTEM_TABLE_PATTERNS = [
  /^gwa_/,
  /^_prisma/,
  /^drizzle/,
  /^migrations?$/,
  /^schema_migrations$/,
  /^flyway/,
  /^alembic/,
  /^django_(?!.*post|.*blog|.*article)/,
  /^auth_/,
  /^(users?|sessions?|accounts?|tokens?|audit_logs?|jobs?|queues?|failed_jobs|cache|password_resets|personal_access_tokens)$/,
];

const BLOG_TABLE_NAME_WEIGHTS: Array<[RegExp, number, string]> = [
  [/^(blog_?posts?|blog_?articles?|posts?|articles?)$/i, 48, "exact_blog_table_name"],
  [/(blog|post|article|editorial|journal|news|story|publication)/i, 32, "blog_semantic_table_name"],
  [/(content|pages?|entries?)/i, 16, "content_semantic_table_name"],
];

const CANONICAL_SYNONYMS: Record<string, string[]> = {
  title: ["title", "headline", "post_title", "article_title", "heading", "name", "subject", "h1"],
  slug: ["slug", "url_slug", "permalink", "path_slug", "post_slug", "handle", "uri_slug"],
  contentHtml: [
    "content_html",
    "contenthtml",
    "body_html",
    "html_content",
    "content",
    "body",
    "article_body",
    "rich_text",
    "html",
    "description_html",
  ],
  contentMarkdown: [
    "content_markdown",
    "contentmarkdown",
    "markdown",
    "md_content",
    "body_markdown",
    "markdown_body",
    "raw_markdown",
  ],
  excerpt: ["excerpt", "summary", "short_description", "short_desc", "teaser", "subtitle", "lead", "abstract"],
  seoTitle: ["seo_title", "seotitle", "meta_title", "metatitle", "og_title", "search_title"],
  seoDescription: [
    "seo_description",
    "seodescription",
    "meta_description",
    "metadescription",
    "meta_desc",
    "og_description",
    "search_description",
  ],
  canonicalUrl: ["canonical_url", "canonicalurl", "canonical_link", "canonical"],
  featuredImageUrl: [
    "featured_image_url",
    "featured_image",
    "cover_image_url",
    "cover_image",
    "cover_url",
    "hero_image",
    "hero_img",
    "thumbnail_url",
    "thumbnail",
    "image_url",
    "image",
    "banner_url",
  ],
  featuredImageAlt: [
    "featured_image_alt",
    "featured_image_alt_text",
    "cover_image_alt",
    "cover_alt",
    "image_alt",
    "alt_text",
  ],
  status: [
    "status",
    "publish_status",
    "publishing_status",
    "state",
    "post_status",
    "article_status",
    "is_published",
    "published",
  ],
  publishedAt: ["published_at", "publishedat", "pub_date", "publish_date", "released_at"],
  scheduledFor: ["scheduled_for", "scheduledfor", "scheduled_at", "publish_at"],
  language: ["language", "locale", "lang", "language_code"],
  schemaJsonLd: ["schema_json_ld", "json_ld", "structured_data", "schema_org", "ld_json"],
  externalId: ["external_article_id", "external_id", "gwa_external_id", "source_id"],
  authorId: ["author_id", "authorid", "user_id", "writer_id", "created_by", "created_by_id", "author_ref"],
  authorName: ["author_name", "author", "writer_name", "byline"],
  categoryId: ["category_id", "categoryid", "cat_id", "primary_category_id", "topic_id"],
  categoryName: ["category_name", "category", "primary_category", "section"],
  tags: ["tags", "tag_list", "keywords", "topics", "labels"],
  createdAt: ["created_at", "createdat"],
  updatedAt: ["updated_at", "updatedat"],
};

function norm(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
}

function normCompact(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function computeSchemaVersionHash(
  models: GwaSchemaModel | GwaSchemaModel[]
): string {
  const list = Array.isArray(models) ? models : [models];
  const canonical = list
    .map((m) => ({
      tableName: m.tableName,
      fields: [...m.fields]
        .map((f) => ({
          name: f.name,
          dataType: f.dataType,
          rawType: f.rawType || "",
          nullable: Boolean(f.nullable),
          hasDefault: Boolean(f.hasDefault),
          isPrimaryKey: Boolean(f.isPrimaryKey),
          isUnique: Boolean(f.isUnique),
          maxLength: f.maxLength ?? null,
          enumValues: f.enumValues ? [...f.enumValues].sort() : [],
          fk: f.foreignKey ? `${f.foreignKey.targetTable}.${f.foreignKey.targetColumn}` : null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.tableName.localeCompare(b.tableName));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function scoreAndRankBlogModels(rawModels: GwaSchemaModel[]): GwaSchemaModel[] {
  const scored = rawModels.map((m) => {
    let score = 0;
    const signals: string[] = [];
    const baseName = m.tableName.includes(".")
      ? m.tableName.split(".").pop() || m.tableName
      : m.tableName;

    if (SYSTEM_TABLE_PATTERNS.some((rx) => rx.test(baseName))) {
      score -= 60;
      signals.push("system_or_connector_table_penalty");
    }

    for (const [rx, pts, sig] of BLOG_TABLE_NAME_WEIGHTS) {
      if (rx.test(baseName)) {
        score += pts;
        signals.push(sig);
        break;
      }
    }

    const fieldNorms = new Set(m.fields.flatMap((f) => [norm(f.name), normCompact(f.name)]));
    const hasSyn = (key: string) =>
      (CANONICAL_SYNONYMS[key] || []).some(
        (s) => fieldNorms.has(norm(s)) || fieldNorms.has(normCompact(s))
      );

    if (hasSyn("title")) {
      score += 18;
      signals.push("has_title_field");
    }
    if (hasSyn("slug")) {
      score += 18;
      signals.push("has_slug_field");
    }
    if (hasSyn("contentHtml") || hasSyn("contentMarkdown")) {
      score += 22;
      signals.push("has_body_content_field");
    }
    if (hasSyn("status") || hasSyn("publishedAt")) {
      score += 10;
      signals.push("has_publish_lifecycle_field");
    }
    if (hasSyn("seoTitle") || hasSyn("seoDescription")) {
      score += 8;
      signals.push("has_seo_fields");
    }
    if (hasSyn("featuredImageUrl")) {
      score += 6;
      signals.push("has_media_field");
    }
    if (hasSyn("authorId") || hasSyn("authorName")) {
      score += 5;
      signals.push("has_author_field");
    }

    const clamped = Math.max(0, Math.min(100, score));
    return {
      ...m,
      confidenceScore: clamped,
      matchedSignals: Array.from(new Set([...(m.matchedSignals || []), ...signals])),
    };
  });

  return scored.sort((a, b) => b.confidenceScore - a.confidenceScore);
}

export function matchFieldForCanonicalKey(
  canonicalKey: string,
  fields: GwaSchemaField[]
): { field: GwaSchemaField; confidence: number } | null {
  const synonyms = CANONICAL_SYNONYMS[canonicalKey] || [];
  if (synonyms.length === 0) return null;

  // Prefer exact synonym order first so content_html beats content_markdown for contentHtml
  for (let idx = 0; idx < synonyms.length; idx += 1) {
    const synNorm = norm(synonyms[idx]);
    const synCompact = normCompact(synonyms[idx]);
    const found = fields.find(
      (f) => norm(f.name) === synNorm || normCompact(f.name) === synCompact
    );
    if (found) {
      return { field: found, confidence: Math.max(60, 100 - idx * 4) };
    }
  }

  // Fuzzy substring matching for custom prefixed fields like blog_post_headline or seo_meta_title_text
  for (const syn of synonyms.slice(0, 4)) {
    const synCompact = normCompact(syn);
    if (synCompact.length < 4) continue;
    const found = fields.find((f) => {
      const fc = normCompact(f.name);
      return fc.includes(synCompact) && !f.isPrimaryKey;
    });
    if (found) {
      return { field: found, confidence: 68 };
    }
  }

  return null;
}

export function suggestStatusTranslations(model: GwaSchemaModel): {
  statusFieldName: string | null;
  translations: Record<string, unknown>;
} {
  const match = matchFieldForCanonicalKey("status", model.fields);
  if (!match) {
    return { statusFieldName: null, translations: {} };
  }
  const f = match.field;
  const dt = f.dataType.toLowerCase();
  if (dt === "boolean" || f.name.toLowerCase().startsWith("is_")) {
    return {
      statusFieldName: f.name,
      translations: {
        draft: false,
        published: true,
        scheduled: false,
      },
    };
  }
  if (dt === "integer" || dt === "number") {
    return {
      statusFieldName: f.name,
      translations: {
        draft: 0,
        published: 1,
        scheduled: 2,
      },
    };
  }
  if (f.enumValues && f.enumValues.length > 0) {
    const findEnum = (candidates: string[]) =>
      f.enumValues?.find((v) => candidates.includes(v.toLowerCase())) || f.enumValues?.[0];
    return {
      statusFieldName: f.name,
      translations: {
        draft: findEnum(["draft", "unpublished", "pending", "inactive"]),
        published: findEnum(["published", "publish", "live", "active", "public"]),
        scheduled: findEnum(["scheduled", "queued", "future", "draft"]),
      },
    };
  }
  // Check default value casing heuristic (e.g., DRAFT vs draft)
  const defStr = typeof f.defaultValue === "string" ? f.defaultValue : "";
  const isUpper = defStr.length > 0 && defStr === defStr.toUpperCase();
  return {
    statusFieldName: f.name,
    translations: {
      draft: isUpper ? "DRAFT" : "draft",
      published: isUpper ? "PUBLISHED" : "published",
      scheduled: isUpper ? "SCHEDULED" : "scheduled",
    },
  };
}

export function suggestRelationships(
  model: GwaSchemaModel,
  allModels: GwaSchemaModel[]
): GwaRelationshipMapping {
  const mapping: GwaRelationshipMapping = {};
  const byTable = new Map(allModels.map((m) => [normCompact(m.tableName.split(".").pop() || m.tableName), m]));

  const authorFk = model.fields.find(
    (f) => f.foreignKey && /(author|user|writer|creator)/i.test(`${f.name} ${f.foreignKey.targetTable}`)
  );
  if (authorFk?.foreignKey) {
    const targetM = byTable.get(normCompact(authorFk.foreignKey.targetTable.split(".").pop() || ""));
    const labelCol = targetM?.fields.find((x) => /^(name|full_name|display_name|email)$/i.test(x.name))?.name || "name";
    mapping.author = {
      strategy: "lookup_or_create",
      targetTable: authorFk.foreignKey.targetTable,
      foreignKeyField: authorFk.name,
      matchField: targetM?.fields.some((x) => x.name === "email") ? "email" : labelCol,
      payloadFields: { nameField: labelCol },
    };
  } else {
    const authorText = matchFieldForCanonicalKey("authorName", model.fields);
    if (authorText) {
      mapping.author = { strategy: "text_column" };
    }
  }

  const catFk = model.fields.find(
    (f) => f.foreignKey && /(categor|topic|section)/i.test(`${f.name} ${f.foreignKey.targetTable}`)
  );
  if (catFk?.foreignKey) {
    mapping.category = {
      strategy: "lookup_or_create",
      targetTable: catFk.foreignKey.targetTable,
      foreignKeyField: catFk.name,
      matchField: "slug",
      allowCreate: true,
    };
  } else {
    const catCol = matchFieldForCanonicalKey("categoryName", model.fields);
    if (catCol) {
      mapping.category = {
        strategy: catCol.field.dataType === "array" ? "string_array" : "text_column",
      };
    }
  }

  // Look for tag join table or direct tags field
  const joinTagModel = allModels.find((m) => {
    const tn = m.tableName.toLowerCase();
    return (
      /(post|article|blog).*tags?|tags?.*(post|article|blog)/.test(tn) &&
      m.fields.some((f) => f.foreignKey)
    );
  });
  if (joinTagModel) {
    const localFk = joinTagModel.fields.find(
      (f) =>
        f.foreignKey &&
        normCompact(f.foreignKey.targetTable) === normCompact(model.tableName)
    );
    const tagFk = joinTagModel.fields.find(
      (f) => f.foreignKey && f !== localFk && /tag/i.test(`${f.name} ${f.foreignKey.targetTable}`)
    );
    if (localFk && tagFk?.foreignKey) {
      mapping.tags = {
        strategy: "many_to_many",
        joinTable: joinTagModel.tableName,
        targetTable: tagFk.foreignKey.targetTable,
        localKey: localFk.name,
        foreignKey: tagFk.name,
        tagNameField: "name",
        tagSlugField: "slug",
        allowCreate: true,
      };
    }
  }
  if (!mapping.tags) {
    const tagCol = matchFieldForCanonicalKey("tags", model.fields);
    if (tagCol) {
      mapping.tags = {
        strategy:
          tagCol.field.dataType === "array"
            ? "string_array"
            : tagCol.field.dataType === "json"
              ? "json_array"
              : "comma_separated",
      };
    }
  }

  const imgField = matchFieldForCanonicalKey("featuredImageUrl", model.fields);
  const altField = matchFieldForCanonicalKey("featuredImageAlt", model.fields);
  if (imgField) {
    if (imgField.field.foreignKey) {
      mapping.featuredImage = {
        strategy: "media_table_fk",
        mediaTable: imgField.field.foreignKey.targetTable,
        foreignKeyField: imgField.field.name,
      };
    } else if (imgField.field.dataType === "json") {
      mapping.featuredImage = {
        strategy: "embedded_json",
        urlField: imgField.field.name,
      };
    } else {
      mapping.featuredImage = {
        strategy: "url_column",
        urlField: imgField.field.name,
        ...(altField ? { altField: altField.field.name } : {}),
      };
    }
  }

  return mapping;
}

export function suggestFieldMapping(
  model: GwaSchemaModel,
  allModels: GwaSchemaModel[]
): {
  targetModel: string;
  targetTable: string;
  schemaVersionHash: string;
  confidenceScore: number;
  fields: Record<string, GwaFieldMappingEntry>;
  statusTranslations: Record<string, unknown>;
  relationshipMapping: GwaRelationshipMapping;
  defaultValues: Record<string, unknown>;
} {
  const fields: Record<string, GwaFieldMappingEntry> = {};
  const usedTargets = new Set<string>();

  const keysToTry = [
    "title",
    "slug",
    "contentHtml",
    "contentMarkdown",
    "excerpt",
    "status",
    "seoTitle",
    "seoDescription",
    "canonicalUrl",
    "featuredImageUrl",
    "featuredImageAlt",
    "publishedAt",
    "scheduledFor",
    "language",
    "schemaJsonLd",
    "externalId",
    "authorId",
    "authorName",
    "categoryId",
    "categoryName",
    "tags",
    "createdAt",
    "updatedAt",
  ];

  let confSum = 0;
  let confCount = 0;
  for (const key of keysToTry) {
    const matched = matchFieldForCanonicalKey(key, model.fields);
    if (!matched) continue;
    // Allow contentHtml + contentMarkdown only to separate fields
    if (usedTargets.has(matched.field.name) && key !== "authorId" && key !== "categoryId") continue;
    usedTargets.add(matched.field.name);
    fields[key] = {
      targetField: matched.field.name,
      transform:
        matched.field.dataType === "boolean" && key === "status"
          ? "boolean_flag"
          : matched.field.dataType === "json" && (key === "schemaJsonLd" || key === "tags")
            ? "json_stringify"
            : "direct",
      confidence: matched.confidence,
      source: "auto",
    };
    confSum += matched.confidence;
    confCount += 1;
  }

  const { translations } = suggestStatusTranslations(model);
  const rels = suggestRelationships(model, allModels);
  const defaultValues: Record<string, unknown> = {};

  // Suggest safe defaults for required enums / booleans / locales that are not mapped
  for (const f of model.fields) {
    if (f.isPrimaryKey || f.nullable || f.hasDefault) continue;
    if (usedTargets.has(f.name)) continue;
    if (f.foreignKey) continue; // handled by relationships or explicit user choice
    if (f.enumValues && f.enumValues.length > 0) {
      defaultValues[f.name] = f.enumValues[0];
    } else if (f.dataType === "boolean") {
      defaultValues[f.name] = false;
    } else if (/^(locale|language|lang)$/i.test(f.name)) {
      defaultValues[f.name] = "en";
    }
  }

  return {
    targetModel: model.name,
    targetTable: model.tableName,
    schemaVersionHash: computeSchemaVersionHash(model),
    confidenceScore: confCount > 0 ? Math.round(confSum / confCount) : 0,
    fields,
    statusTranslations: translations,
    relationshipMapping: rels,
    defaultValues,
  };
}

function normalizeMappingEntries(
  rawMapping: Record<string, string | GwaFieldMappingEntry>
): Record<string, GwaFieldMappingEntry> {
  const out: Record<string, GwaFieldMappingEntry> = {};
  for (const [k, v] of Object.entries(rawMapping || {})) {
    if (typeof v === "string") {
      if (v.trim()) out[k] = { targetField: v.trim(), transform: "direct", source: "manual" };
    } else if (v && typeof v === "object" && typeof v.targetField === "string" && v.targetField.trim()) {
      out[k] = {
        targetField: v.targetField.trim(),
        transform: v.transform || "direct",
        defaultValue: v.defaultValue,
        confidence: v.confidence,
        source: v.source || "manual",
      };
    }
  }
  return out;
}

function coerceValueForField(
  field: GwaSchemaField,
  rawVal: unknown,
  canonicalKey: string,
  statusTranslations?: Record<string, unknown>
): { ok: true; value: unknown } | { ok: false; actualType: string; reason: string } {
  if (rawVal === undefined) return { ok: true, value: undefined };
  if (rawVal === null) {
    return field.nullable
      ? { ok: true, value: null }
      : { ok: false, actualType: "null", reason: `Target field "${field.name}" is NOT NULL.` };
  }

  let val: unknown = rawVal;
  if (canonicalKey === "status" && statusTranslations && typeof rawVal === "string") {
    const key = rawVal.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(statusTranslations, key)) {
      val = statusTranslations[key];
    }
  }

  const dt = field.dataType.toLowerCase();
  if (dt === "boolean") {
    if (typeof val === "boolean") return { ok: true, value: val };
    if (val === "true" || val === 1 || val === "published") return { ok: true, value: true };
    if (val === "false" || val === 0 || val === "draft" || val === "scheduled") return { ok: true, value: false };
    return { ok: false, actualType: typeof val, reason: `Cannot coerce "${String(val)}" to boolean.` };
  }

  if (dt === "integer" || dt === "number" || dt === "float") {
    const num = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(num)) {
      return { ok: false, actualType: typeof val, reason: `Expected numeric value for "${field.name}".` };
    }
    if (dt === "integer" && !Number.isInteger(num)) {
      return { ok: false, actualType: "float", reason: `Expected integer value for "${field.name}".` };
    }
    return { ok: true, value: num };
  }

  if (dt === "json") {
    if (typeof val === "object") return { ok: true, value: val };
    if (typeof val === "string") {
      try {
        return { ok: true, value: JSON.parse(val) };
      } catch {
        return { ok: false, actualType: "string", reason: `Value for JSON field "${field.name}" is not valid JSON.` };
      }
    }
    return { ok: false, actualType: typeof val, reason: `Expected JSON object/array for "${field.name}".` };
  }

  if (dt === "datetime") {
    const d = val instanceof Date ? val : new Date(String(val));
    if (Number.isNaN(d.getTime())) {
      return { ok: false, actualType: typeof val, reason: `Invalid ISO timestamp for "${field.name}".` };
    }
    return { ok: true, value: d.toISOString() };
  }

  if (field.enumValues && field.enumValues.length > 0) {
    const s = String(val);
    if (!field.enumValues.includes(s)) {
      return {
        ok: false,
        actualType: "enum_mismatch",
        reason: `Value "${s}" is not allowed for enum column "${field.name}" (allowed: ${field.enumValues.join(", ")}).`,
      };
    }
  }

  if (typeof val === "object" && !Array.isArray(val)) {
    return { ok: true, value: JSON.stringify(val) };
  }

  return { ok: true, value: val };
}

export function buildAndValidateNativePayload(params: {
  model: GwaSchemaModel;
  allModels: GwaSchemaModel[];
  mapping: Record<string, string | GwaFieldMappingEntry>;
  relationshipMapping?: GwaRelationshipMapping;
  statusTranslations?: Record<string, unknown>;
  defaultValues?: Record<string, unknown>;
  expectedSchemaHash?: string;
  sampleArticle?: Record<string, unknown>;
}): GwaMappingValidationResponse {
  const currentHash = computeSchemaVersionHash(params.model);
  const driftDetected = Boolean(
    params.expectedSchemaHash && params.expectedSchemaHash !== currentHash
  );
  const entries = normalizeMappingEntries(params.mapping);
  const fieldByName = new Map(params.model.fields.map((f) => [f.name, f]));

  const errors: string[] = [];
  const warnings: string[] = [];
  const requiredMissing: string[] = [];
  const typeMismatches: GwaMappingValidationResponse["typeMismatches"] = [];
  const fkIssues: string[] = [];
  const dryRunRecord: Record<string, unknown> = {};
  const dryRunRelationalOps: Array<Record<string, unknown>> = [];

  const sample: Record<string, unknown> = {
    externalArticleId: "sample-gwa-art-001",
    title: "How Automated AI Publishing Scales Organic Traffic",
    slug: sanitizeSlug(String(params.sampleArticle?.slug || params.sampleArticle?.title || "how-automated-ai-publishing-scales")),
    contentHtml: sanitizeArticleHtml(
      String(params.sampleArticle?.contentHtml || "<h2>Key Strategy</h2><p>Validated native content payload.</p>")
    ),
    contentMarkdown: String(params.sampleArticle?.contentMarkdown || "## Key Strategy\n\nValidated native content payload."),
    excerpt: String(params.sampleArticle?.excerpt || "A concise validation summary."),
    status: String(params.sampleArticle?.status || "published"),
    seoTitle: String(params.sampleArticle?.seoTitle || "How Automated AI Publishing Scales Organic Traffic"),
    seoDescription: String(params.sampleArticle?.seoDescription || "Meta description under 160 chars."),
    canonicalUrl: params.sampleArticle?.canonicalUrl || "https://example.com/blog/sample",
    featuredImageUrl:
      (params.sampleArticle?.featuredImage as { url?: string } | undefined)?.url ||
      params.sampleArticle?.featuredImageUrl ||
      "https://example.com/cover.jpg",
    featuredImageAlt:
      (params.sampleArticle?.featuredImage as { altText?: string } | undefined)?.altText ||
      params.sampleArticle?.featuredImageAlt ||
      "Featured cover image",
    publishedAt: params.sampleArticle?.publishedAt || new Date().toISOString(),
    scheduledFor: params.sampleArticle?.scheduledFor || null,
    language: params.sampleArticle?.language || "en",
    schemaJsonLd: params.sampleArticle?.schemaJsonLd || { "@context": "https://schema.org", "@type": "BlogPosting" },
    authorName: params.sampleArticle?.authorName || "GrowAImaster Editorial",
    categoryName:
      Array.isArray(params.sampleArticle?.categories) && params.sampleArticle?.categories.length > 0
        ? String(params.sampleArticle.categories[0])
        : "Guides",
    tags: Array.isArray(params.sampleArticle?.tags) ? params.sampleArticle.tags : ["growth", "seo"],
    ...(params.sampleArticle || {}),
  };

  const mappedTargets = new Set<string>();

  // 1. Validate mapped targets exist & types coerce cleanly
  for (const [canonicalKey, entry] of Object.entries(entries)) {
    const targetField = fieldByName.get(entry.targetField);
    if (!targetField) {
      errors.push(`Mapped target field "${entry.targetField}" (from "${canonicalKey}") does not exist on model "${params.model.tableName}".`);
      continue;
    }
    mappedTargets.add(targetField.name);

    let candidateVal =
      sample[canonicalKey] !== undefined
        ? sample[canonicalKey]
        : entry.defaultValue !== undefined
          ? entry.defaultValue
          : undefined;

    if (canonicalKey === "contentHtml" && typeof candidateVal === "string") {
      candidateVal = sanitizeArticleHtml(candidateVal);
    }
    if (canonicalKey === "slug" && typeof candidateVal === "string") {
      candidateVal = sanitizeSlug(candidateVal);
    }
    if (entry.transform === "array_join" && Array.isArray(candidateVal)) {
      candidateVal = candidateVal.join(", ");
    }

    const coerced = coerceValueForField(
      targetField,
      candidateVal,
      canonicalKey,
      params.statusTranslations
    );
    if (!coerced.ok) {
      typeMismatches.push({
        targetField: targetField.name,
        expectedType: targetField.rawType || targetField.dataType,
        actualType: coerced.actualType,
        reason: coerced.reason,
      });
      errors.push(coerced.reason);
    } else if (coerced.value !== undefined) {
      if (
        targetField.maxLength &&
        typeof coerced.value === "string" &&
        coerced.value.length > targetField.maxLength
      ) {
        warnings.push(
          `Value for "${targetField.name}" (${coerced.value.length} chars) exceeds column limit (${targetField.maxLength}); publisher will truncate safely.`
        );
      }
      dryRunRecord[targetField.name] = coerced.value;
    }
  }

  // 2. Apply explicit defaultValues for native columns
  for (const [col, defVal] of Object.entries(params.defaultValues || {})) {
    const targetField = fieldByName.get(col);
    if (!targetField) {
      warnings.push(`Default value configured for unknown field "${col}".`);
      continue;
    }
    mappedTargets.add(col);
    const coerced = coerceValueForField(targetField, defVal, col, params.statusTranslations);
    if (!coerced.ok) {
      typeMismatches.push({
        targetField: col,
        expectedType: targetField.rawType || targetField.dataType,
        actualType: coerced.actualType,
        reason: coerced.reason,
      });
      errors.push(coerced.reason);
    } else if (dryRunRecord[col] === undefined) {
      dryRunRecord[col] = coerced.value;
    }
  }

  // 3. Validate relationship handlers & FK integrity
  const rels = params.relationshipMapping || {};
  const modelTableSet = new Set(params.allModels.map((m) => m.tableName));

  if (rels.author && rels.author.strategy !== "none") {
    if (rels.author.foreignKeyField) {
      const fkCol = fieldByName.get(rels.author.foreignKeyField);
      if (!fkCol) {
        fkIssues.push(`Author FK field "${rels.author.foreignKeyField}" not found on "${params.model.tableName}".`);
      } else {
        mappedTargets.add(fkCol.name);
        if (rels.author.strategy === "fixed_id") {
          if (rels.author.defaultAuthorId === undefined || rels.author.defaultAuthorId === "") {
            fkIssues.push(`Author strategy is "fixed_id" but defaultAuthorId is empty.`);
          } else {
            dryRunRecord[fkCol.name] = rels.author.defaultAuthorId;
          }
        } else if (rels.author.strategy === "lookup_or_create") {
          if (rels.author.targetTable && params.allModels.length > 0 && !modelTableSet.has(rels.author.targetTable)) {
            fkIssues.push(`Author targetTable "${rels.author.targetTable}" was not found in discovered schema.`);
          } else {
            dryRunRelationalOps.push({
              type: "resolve_or_create_fk",
              role: "author",
              targetTable: rels.author.targetTable,
              foreignKeyField: fkCol.name,
              matchField: rels.author.matchField || "name",
              value: rels.author.defaultAuthorName || sample.authorName,
            });
            dryRunRecord[fkCol.name] = "<resolved_author_id>";
          }
        }
      }
    }
  }

  if (rels.category && rels.category.strategy !== "none") {
    if (rels.category.foreignKeyField) {
      const fkCol = fieldByName.get(rels.category.foreignKeyField);
      if (!fkCol) {
        fkIssues.push(`Category FK field "${rels.category.foreignKeyField}" not found on "${params.model.tableName}".`);
      } else {
        mappedTargets.add(fkCol.name);
        if (rels.category.strategy === "fixed_id") {
          if (rels.category.defaultCategoryId === undefined || rels.category.defaultCategoryId === "") {
            fkIssues.push(`Category strategy is "fixed_id" but defaultCategoryId is empty.`);
          } else {
            dryRunRecord[fkCol.name] = rels.category.defaultCategoryId;
          }
        } else {
          dryRunRelationalOps.push({
            type: "resolve_or_create_fk",
            role: "category",
            targetTable: rels.category.targetTable,
            foreignKeyField: fkCol.name,
            matchField: rels.category.matchField || "slug",
            value: rels.category.defaultCategoryName || sample.categoryName,
          });
          dryRunRecord[fkCol.name] = "<resolved_category_id>";
        }
      }
    }
  }

  if (rels.tags && rels.tags.strategy === "many_to_many") {
    dryRunRelationalOps.push({
      type: "sync_m2m_tags",
      joinTable: rels.tags.joinTable,
      targetTable: rels.tags.targetTable,
      tags: sample.tags,
    });
  }

  if (fkIssues.length > 0) {
    errors.push(...fkIssues);
  }

  // 4. Strict check for EVERY required (NOT NULL, no DB default, non-PK) column on native model
  for (const f of params.model.fields) {
    if (f.isPrimaryKey || f.nullable || f.hasDefault) continue;
    const timestampAuto = /^(created_at|createdat|updated_at|updatedat)$/i.test(f.name);
    if (!mappedTargets.has(f.name)) {
      if (timestampAuto) {
        dryRunRecord[f.name] = new Date().toISOString();
        continue;
      }
      requiredMissing.push(f.name);
      errors.push(
        `Required database column "${f.name}" (${f.rawType || f.dataType}, NOT NULL without default) is not mapped and has no default value.`
      );
    }
  }

  // Ensure minimum semantic completeness checks
  if (!entries.title && !params.model.fields.some((f) => /^(title|headline|name)$/i.test(f.name))) {
    warnings.push("No title mapping configured; articles should map to a title/headline column.");
  }

  if (driftDetected) {
    warnings.push(
      `Schema drift detected: expected hash ${params.expectedSchemaHash?.slice(0, 12)} vs current ${currentHash.slice(0, 12)}. Review and save mapping.`
    );
  }

  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    targetModel: params.model.name,
    schemaVersionHash: currentHash,
    driftDetected,
    requiredMissing,
    typeMismatches,
    fkIssues,
    errors,
    warnings,
    dryRunRecord,
    dryRunRelationalOps,
  };
}

export function detectSchemaDriftBetweenModels(params: {
  previousModel: GwaSchemaModel | null;
  currentModel: GwaSchemaModel;
  mappedTargetFields?: string[];
}): {
  driftDetected: boolean;
  severity: "none" | "non_breaking" | "breaking";
  previousHash: string | null;
  currentHash: string;
  addedFields: Array<{ name: string; dataType: string; requiredWithoutDefault: boolean }>;
  removedMappedFields: Array<{ canonicalField: string; targetField: string }>;
  typeChangedFields: Array<{ targetField: string; previousType: string; currentType: string }>;
  nullabilityTightenedFields: Array<{ targetField: string }>;
  relationshipChanges: string[];
  summary: string;
} {
  const currentHash = computeSchemaVersionHash(params.currentModel);
  const previousHash = params.previousModel ? computeSchemaVersionHash(params.previousModel) : null;
  if (!params.previousModel || previousHash === currentHash) {
    return {
      driftDetected: false,
      severity: "none",
      previousHash,
      currentHash,
      addedFields: [],
      removedMappedFields: [],
      typeChangedFields: [],
      nullabilityTightenedFields: [],
      relationshipChanges: [],
      summary: "No schema drift detected.",
    };
  }

  const prevByName = new Map(params.previousModel.fields.map((f) => [f.name, f]));
  const currByName = new Map(params.currentModel.fields.map((f) => [f.name, f]));
  const mappedSet = new Set(params.mappedTargetFields || []);

  const addedFields: Array<{ name: string; dataType: string; requiredWithoutDefault: boolean }> = [];
  for (const cf of params.currentModel.fields) {
    if (!prevByName.has(cf.name)) {
      addedFields.push({
        name: cf.name,
        dataType: cf.dataType,
        requiredWithoutDefault: !cf.isPrimaryKey && !cf.nullable && !cf.hasDefault,
      });
    }
  }

  const removedMappedFields: Array<{ canonicalField: string; targetField: string }> = [];
  for (const mf of mappedSet) {
    if (!currByName.has(mf)) {
      removedMappedFields.push({ canonicalField: mf, targetField: mf });
    }
  }

  const typeChangedFields: Array<{ targetField: string; previousType: string; currentType: string }> = [];
  const nullabilityTightenedFields: Array<{ targetField: string }> = [];
  for (const pf of params.previousModel.fields) {
    const cf = currByName.get(pf.name);
    if (!cf) continue;
    if (pf.dataType !== cf.dataType) {
      typeChangedFields.push({
        targetField: cf.name,
        previousType: pf.rawType || pf.dataType,
        currentType: cf.rawType || cf.dataType,
      });
    }
    if (pf.nullable && !cf.nullable && !cf.hasDefault) {
      nullabilityTightenedFields.push({ targetField: cf.name });
    }
  }

  const breaking =
    removedMappedFields.length > 0 ||
    addedFields.some((a) => a.requiredWithoutDefault) ||
    typeChangedFields.some((t) => mappedSet.size === 0 || mappedSet.has(t.targetField)) ||
    nullabilityTightenedFields.some((n) => mappedSet.size === 0 || mappedSet.has(n.targetField));

  const severity: "none" | "non_breaking" | "breaking" = breaking ? "breaking" : "non_breaking";
  const parts: string[] = [];
  if (removedMappedFields.length) parts.push(`${removedMappedFields.length} mapped column(s) removed`);
  if (addedFields.some((a) => a.requiredWithoutDefault)) parts.push("new NOT NULL column(s) without defaults added");
  else if (addedFields.length) parts.push(`${addedFields.length} optional/default column(s) added`);
  if (typeChangedFields.length) parts.push(`${typeChangedFields.length} column type change(s)`);
  if (nullabilityTightenedFields.length) parts.push(`${nullabilityTightenedFields.length} column(s) became required`);

  return {
    driftDetected: true,
    severity,
    previousHash,
    currentHash,
    addedFields,
    removedMappedFields,
    typeChangedFields,
    nullabilityTightenedFields,
    relationshipChanges: [],
    summary: parts.length > 0 ? parts.join("; ") : "Schema structure changed.",
  };
}
