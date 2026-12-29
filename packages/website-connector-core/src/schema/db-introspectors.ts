import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  GwaDatabaseType,
  GwaFieldMappingEntry,
  GwaMappingValidationRequest,
  GwaMappingValidationResponse,
  GwaRelationshipMapping,
  GwaSchemaDiscoveryResponse,
  GwaSchemaField,
  GwaSchemaModel,
  GwaSchemaRelationship,
} from "@growaimaster/website-connector-protocol";
import { sanitizeArticleHtml, sanitizeSlug } from "../sanitize.js";
import type {
  ConnectorArticleRecord,
  ConnectorDatabaseAdapter,
  ConnectorStoredImageInput,
  ConnectorStoredImageResult,
} from "../types.js";

type ConnectorArticleCreateInput = Parameters<ConnectorDatabaseAdapter["createArticle"]>[0];
type ConnectorArticlePatchInput = Parameters<ConnectorDatabaseAdapter["updateArticle"]>[1];
import {
  buildAndValidateNativePayload,
  computeSchemaVersionHash,
  scoreAndRankBlogModels,
  suggestFieldMapping,
} from "./discovery-engine.js";

export interface ActiveMappingConfig {
  targetModel?: string;
  targetTable: string;
  schemaVersionHash?: string;
  fields: Record<string, string | GwaFieldMappingEntry>;
  relationshipMapping?: GwaRelationshipMapping;
  statusTranslations?: Record<string, unknown>;
  defaultValues?: Record<string, unknown>;
}

export interface NativeSchemaCapableAdapter extends ConnectorDatabaseAdapter {
  storageMode: "native";
  databaseType: GwaDatabaseType;
  ormAdapter: string;
  discoverSchema(): Promise<GwaSchemaDiscoveryResponse>;
  validateMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse>;
  previewMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse>;
  setActiveMapping?(mapping: ActiveMappingConfig): void;
  getActiveMapping?(): ActiveMappingConfig | null;
}

export class ConnectorNativeValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, statusCode = 422, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ConnectorNativeValidationError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function safeIdent(ident: string): string {
  const cleaned = ident.trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(cleaned)) {
    throw new ConnectorNativeValidationError("INVALID_IDENTIFIER", `Unsafe SQL identifier "${ident}".`, 400);
  }
  return cleaned;
}

function quotePgTable(table: string): string {
  return safeIdent(table)
    .split(".")
    .map((p) => `"${p.replace(/"/g, '""')}"`)
    .join(".");
}

function quoteMysqlTable(table: string): string {
  return safeIdent(table)
    .split(".")
    .map((p) => `\`${p.replace(/`/g, "``")}\``)
    .join(".");
}

function quoteSqliteIdent(ident: string): string {
  const base = safeIdent(ident).split(".").pop() || ident;
  return `"${base.replace(/"/g, '""')}"`;
}

function mapSqlTypeToCanonical(rawType: string): string {
  const t = rawType.toLowerCase();
  if (/(bool|tinyint\(1\))/.test(t)) return "boolean";
  if (/(bigint|smallint|integer|int|serial)/.test(t) && !/interval|point/.test(t)) return "integer";
  if (/(numeric|decimal|real|double|float)/.test(t)) return "float";
  if (/(jsonb|json)/.test(t)) return "json";
  if (/(timestamp|datetime|date|timestamptz)/.test(t)) return "datetime";
  if (t.endsWith("[]") || t === "array") return "array";
  if (/(text|clob|longtext|mediumtext)/.test(t)) return "text";
  if (/uuid/.test(t)) return "uuid";
  return "string";
}

function buildPublicUrl(siteUrl: string, blogUrlStructure: string, blogBasePath: string, slug: string): string {
  const cleanSite = siteUrl.replace(/\/$/, "");
  const cleanBase = `/${(blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
  const cleanSlug = sanitizeSlug(slug);
  if (blogUrlStructure && blogUrlStructure.includes("{slug}")) {
    const pathPart = blogUrlStructure.startsWith("/") ? blogUrlStructure : `/${blogUrlStructure}`;
    return `${cleanSite}${pathPart.replace("{slug}", cleanSlug)}`;
  }
  return `${cleanSite}${cleanBase}/${cleanSlug}`;
}

function reverseTranslateStatus(
  rawStatus: unknown,
  statusTranslations?: Record<string, unknown>
): ConnectorArticleRecord["status"] {
  if (typeof rawStatus === "boolean") return rawStatus ? "published" : "draft";
  if (typeof rawStatus === "number") return rawStatus === 1 ? "published" : "draft";
  if (statusTranslations) {
    for (const [k, v] of Object.entries(statusTranslations)) {
      if (v === rawStatus && (k === "draft" || k === "published" || k === "scheduled")) {
        return k;
      }
    }
  }
  const s = String(rawStatus || "draft").toLowerCase();
  if (s === "published" || s === "live" || s === "publish" || s === "active") return "published";
  if (s === "scheduled" || s === "future") return "scheduled";
  return "draft";
}

function normalizeMappingArg(
  input: ConnectorArticleCreateInput,
  fallbackMapping: ActiveMappingConfig | null,
  discovered: GwaSchemaDiscoveryResponse
): ActiveMappingConfig {
  const extMeta = (input as unknown as Record<string, unknown>);
  const rawOverride = extMeta.nativeMapping as Partial<ActiveMappingConfig> | undefined;
  if (rawOverride && rawOverride.targetTable && rawOverride.fields) {
    return {
      targetModel: rawOverride.targetModel || rawOverride.targetTable,
      targetTable: rawOverride.targetTable,
      schemaVersionHash: rawOverride.schemaVersionHash,
      fields: rawOverride.fields,
      relationshipMapping: rawOverride.relationshipMapping,
      statusTranslations: rawOverride.statusTranslations,
      defaultValues: rawOverride.defaultValues,
    };
  }
  if (fallbackMapping) return fallbackMapping;
  if (discovered.recommendedModel && discovered.suggestedMapping) {
    return {
      targetModel: discovered.suggestedMapping.targetModel,
      targetTable: discovered.suggestedMapping.targetTable,
      schemaVersionHash: discovered.suggestedMapping.schemaVersionHash,
      fields: discovered.suggestedMapping.fields,
      relationshipMapping: discovered.suggestedRelationships,
      statusTranslations: discovered.suggestedStatusTranslations,
      defaultValues: discovered.suggestedMapping.defaultValues,
    };
  }
  throw new ConnectorNativeValidationError(
    "NO_BLOG_MODEL_MAPPED",
    "Could not determine a target native blog table/model. Configure field mapping first.",
    422
  );
}

function extractArticleSample(input: ConnectorArticleCreateInput): Record<string, unknown> {
  return {
    externalArticleId: input.externalArticleId,
    title: input.title,
    slug: input.slug,
    contentHtml: input.sanitizedHtml || input.contentHtml,
    contentMarkdown: input.contentMarkdown,
    excerpt: input.excerpt,
    status: input.status,
    seoTitle: input.seoTitle || input.title,
    seoDescription: input.seoDescription || input.excerpt,
    canonicalUrl: input.canonicalUrl,
    featuredImageUrl: input.storedFeaturedImageUrl ?? input.featuredImage?.url ?? null,
    featuredImageAlt: input.featuredImage?.altText ?? "",
    publishedAt: input.publishedAt || (input.status === "published" ? new Date().toISOString() : null),
    scheduledFor: input.scheduledFor || null,
    language: input.language || "en",
    schemaJsonLd: (input as unknown as { schemaJsonLd?: unknown }).schemaJsonLd || {},
    externalId: input.externalArticleId,
    authorName: (input as unknown as { authorName?: string }).authorName || "GrowAImaster Editorial",
    categoryName: input.categories?.[0] || "General",
    tags: input.tags || [],
  };
}

function pickPrimaryKeyColumn(model: GwaSchemaModel): string {
  return model.fields.find((f) => f.isPrimaryKey)?.name || "id";
}

function findMappedTarget(
  fields: Record<string, string | GwaFieldMappingEntry>,
  canonicalKey: string
): string | null {
  const entry = fields[canonicalKey];
  if (!entry) return null;
  return typeof entry === "string" ? entry : entry.targetField;
}

function toSafeIsoDate(val: unknown): string {
  if (!val) return new Date().toISOString();
  const d = val instanceof Date ? val : new Date(typeof val === "number" ? val : String(val));
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function toOptionalIsoDate(val: unknown): string | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(typeof val === "number" ? val : String(val));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function buildReverseRowReader(params: {
  row: Record<string, unknown>;
  nativeId: string;
  externalArticleId: string;
  mapping: ActiveMappingConfig;
  siteUrl: string;
  blogBasePath: string;
  blogUrlStructure?: string;
}): ConnectorArticleRecord {
  const getVal = (k: string): unknown => {
    const col = findMappedTarget(params.mapping.fields, k);
    return col ? params.row[col] : undefined;
  };
  const slug = String(getVal("slug") || sanitizeSlug(String(getVal("title") || params.nativeId)));
  const title = String(getVal("title") || "Untitled Article");
  const status = reverseTranslateStatus(getVal("status"), params.mapping.statusTranslations);
  const publishedUrl = buildPublicUrl(
    params.siteUrl,
    params.blogUrlStructure || "/blog/{slug}",
    params.blogBasePath,
    slug
  );
  const imgRaw = getVal("featuredImageUrl");
  let imgUrl: string | null = null;
  if (typeof imgRaw === "string") imgUrl = imgRaw;
  else if (imgRaw && typeof imgRaw === "object" && "url" in imgRaw) imgUrl = String((imgRaw as { url?: string }).url || "");

  return {
    externalArticleId: params.externalArticleId,
    customerArticleId: params.nativeId,
    slug,
    title,
    excerpt: String(getVal("excerpt") || ""),
    contentHtml: String(getVal("contentHtml") || ""),
    contentMarkdown: String(getVal("contentMarkdown") || ""),
    seoTitle: String(getVal("seoTitle") || ""),
    seoDescription: String(getVal("seoDescription") || ""),
    canonicalUrl: getVal("canonicalUrl") ? String(getVal("canonicalUrl")) : null,
    featuredImageUrl: imgUrl || null,
    featuredImageAltText: getVal("featuredImageAlt") ? String(getVal("featuredImageAlt")) : null,
    categories: Array.isArray(getVal("categoryName")) ? (getVal("categoryName") as string[]) : [],
    tags: Array.isArray(getVal("tags")) ? (getVal("tags") as string[]) : [],
    status,
    publishedUrl,
    publishedAt: toOptionalIsoDate(getVal("publishedAt")),
    scheduledFor: toOptionalIsoDate(getVal("scheduledFor")),
    language: String(getVal("language") || "en"),
    updatedAt: toSafeIsoDate(getVal("updatedAt")),
  };
}

// ============================================================================
// 1. POSTGRESQL NATIVE BLOG ADAPTER (information_schema + pg_constraint)
// ============================================================================

export interface PgQueryLike {
  query: <R = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ) => Promise<{ rows: R[]; rowCount?: number | null }>;
}

export function createPgNativeBlogAdapter(params: {
  pool: PgQueryLike;
  siteUrl: string;
  blogBasePath?: string;
  blogUrlStructure?: string;
  ormAdapter?: string;
  linksTable?: string;
  defaultMapping?: ActiveMappingConfig | null;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
  cacheRevalidator?: (req: { paths: string[]; tags: string[]; slug?: string }) => Promise<{ paths: string[]; tags: string[] }>;
}): NativeSchemaCapableAdapter {
  const linksTable = safeIdent(params.linksTable || "gwa_native_article_links");
  const blogBasePath = `/${(params.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
  let activeMapping: ActiveMappingConfig | null = params.defaultMapping || null;
  let linksEnsured = false;

  async function ensureLinksTable() {
    if (linksEnsured) return;
    await params.pool.query(`
      CREATE TABLE IF NOT EXISTS ${quotePgTable(linksTable)} (
        external_article_id TEXT PRIMARY KEY,
        target_table TEXT NOT NULL,
        native_record_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        mapping_version_hash TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    linksEnsured = true;
  }

  async function introspectPgModels(): Promise<GwaSchemaModel[]> {
    const tablesRes = await params.pool.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name
       FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         AND table_type = 'BASE TABLE'
       ORDER BY table_schema, table_name`
    );

    const colsRes = await params.pool.query<{
      table_schema: string;
      table_name: string;
      column_name: string;
      data_type: string;
      udt_name: string;
      is_nullable: string;
      column_default: string | null;
      character_maximum_length: number | null;
    }>(
      `SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name, ordinal_position`
    );

    const consRes = await params.pool.query<{
      table_schema: string;
      table_name: string;
      column_name: string;
      constraint_type: string;
      foreign_table_schema: string | null;
      foreign_table_name: string | null;
      foreign_column_name: string | null;
    }>(
      `SELECT tc.table_schema, tc.table_name, kcu.column_name, tc.constraint_type,
              ccu.table_schema AS foreign_table_schema,
              ccu.table_name AS foreign_table_name,
              ccu.column_name AS foreign_column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       LEFT JOIN information_schema.constraint_column_usage ccu
         ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
       WHERE tc.table_schema NOT IN ('pg_catalog', 'information_schema')`
    );

    const enumsRes = await params.pool.query<{ udt_name: string; enumlabel: string }>(
      `SELECT t.typname AS udt_name, e.enumlabel
       FROM pg_type t
       JOIN pg_enum e ON t.oid = e.enumtypid
       ORDER BY t.typname, e.enumsortorder`
    );
    const enumMap = new Map<string, string[]>();
    for (const r of enumsRes.rows) {
      const list = enumMap.get(r.udt_name) || [];
      list.push(r.enumlabel);
      enumMap.set(r.udt_name, list);
    }

    const pkMap = new Set<string>();
    const uniqMap = new Set<string>();
    const fkMap = new Map<string, GwaSchemaField["foreignKey"]>();
    for (const c of consRes.rows) {
      const key = `${c.table_schema}.${c.table_name}.${c.column_name}`;
      if (c.constraint_type === "PRIMARY KEY") pkMap.add(key);
      if (c.constraint_type === "UNIQUE") uniqMap.add(key);
      if (c.constraint_type === "FOREIGN KEY" && c.foreign_table_name && c.foreign_column_name) {
        const targetTable =
          c.foreign_table_schema && c.foreign_table_schema !== "public"
            ? `${c.foreign_table_schema}.${c.foreign_table_name}`
            : c.foreign_table_name;
        fkMap.set(key, {
          targetTable,
          targetColumn: c.foreign_column_name,
          relationType: "many_to_one",
        });
      }
    }

    const colsByTable = new Map<string, GwaSchemaField[]>();
    const relsByTable = new Map<string, GwaSchemaRelationship[]>();
    for (const col of colsRes.rows) {
      const fullTable = `${col.table_schema}.${col.table_name}`;
      const key = `${col.table_schema}.${col.table_name}.${col.column_name}`;
      const enumVals = enumMap.get(col.udt_name);
      const rawT =
        col.data_type === "USER-DEFINED"
          ? col.udt_name
          : col.data_type === "ARRAY"
            ? `${col.udt_name.replace(/^_/, "")}[]`
            : col.data_type;
      const fk = fkMap.get(key) || null;
      const field: GwaSchemaField = {
        name: col.column_name,
        dbColumn: col.column_name,
        dataType: enumVals ? "string" : mapSqlTypeToCanonical(rawT),
        rawType: rawT,
        nullable: col.is_nullable === "YES",
        hasDefault: col.column_default !== null,
        defaultValue: col.column_default ?? undefined,
        isPrimaryKey: pkMap.has(key),
        isUnique: uniqMap.has(key) || pkMap.has(key),
        maxLength: col.character_maximum_length ?? null,
        ...(enumVals ? { enumValues: enumVals } : {}),
        foreignKey: fk,
      };
      const arr = colsByTable.get(fullTable) || [];
      arr.push(field);
      colsByTable.set(fullTable, arr);

      if (fk) {
        const rArr = relsByTable.get(fullTable) || [];
        rArr.push({
          name: fk.targetTable,
          relationType: "belongsTo",
          localField: col.column_name,
          targetModel: fk.targetTable,
          targetTable: fk.targetTable,
          foreignKeyColumn: col.column_name,
        });
        relsByTable.set(fullTable, rArr);
      }
    }

    const models: GwaSchemaModel[] = tablesRes.rows.map((t) => {
      const full = `${t.table_schema}.${t.table_name}`;
      const displayTable = t.table_schema === "public" ? t.table_name : full;
      return {
        name: displayTable,
        tableName: displayTable,
        schemaName: t.table_schema,
        confidenceScore: 0,
        matchedSignals: [],
        fields: colsByTable.get(full) || [],
        relationships: relsByTable.get(full) || [],
      };
    });

    return scoreAndRankBlogModels(models);
  }

  async function discoverSchema(): Promise<GwaSchemaDiscoveryResponse> {
    const ranked = await introspectPgModels();
    const top = ranked.find((m) => m.confidenceScore >= 25) || ranked[0] || null;
    const suggestion = top ? suggestFieldMapping(top, ranked) : null;
    return {
      ok: true,
      storageMode: "native",
      databaseType: "postgresql",
      ormAdapter: params.ormAdapter || "raw_sql",
      schemaVersionHash: computeSchemaVersionHash(ranked),
      candidateModels: ranked,
      recommendedModel: top ? top.tableName : null,
      suggestedMapping: suggestion
        ? {
            mappingMode: "auto",
            targetModel: suggestion.targetModel,
            targetTable: suggestion.targetTable,
            schemaVersionHash: suggestion.schemaVersionHash,
            confidenceScore: suggestion.confidenceScore,
            fields: suggestion.fields,
            statusTranslations: suggestion.statusTranslations,
            defaultValues: suggestion.defaultValues,
            relationshipMapping: suggestion.relationshipMapping,
          }
        : null,
      suggestedRelationships: suggestion?.relationshipMapping,
      suggestedStatusTranslations: suggestion?.statusTranslations,
      discoveredAt: new Date().toISOString(),
    };
  }

  async function validateMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse> {
    const models = await introspectPgModels();
    const target = models.find(
      (m) => m.tableName === req.targetModel || m.name === req.targetModel || `public.${m.tableName}` === req.targetModel
    );
    if (!target) {
      return {
        ok: false,
        valid: false,
        targetModel: req.targetModel,
        schemaVersionHash: computeSchemaVersionHash(models),
        driftDetected: true,
        requiredMissing: [],
        typeMismatches: [],
        fkIssues: [],
        errors: [`Target model "${req.targetModel}" does not exist in PostgreSQL schema.`],
        warnings: [],
      };
    }
    return buildAndValidateNativePayload({
      model: target,
      allModels: models,
      mapping: req.mapping || (req as { fields?: typeof req.mapping }).fields || {},
      relationshipMapping: req.relationshipMapping,
      statusTranslations: req.statusTranslations,
      defaultValues: req.defaultValues,
      expectedSchemaHash: req.schemaVersionHash,
      sampleArticle: req.sampleArticle,
    });
  }

  async function resolvePgFk(paramsFk: {
    targetTable: string;
    matchField: string;
    matchValue: unknown;
    extraInsertFields: Record<string, unknown>;
    models: GwaSchemaModel[];
    allowCreate: boolean;
  }): Promise<unknown> {
    const targetModel = paramsFk.models.find(
      (m) => m.tableName === paramsFk.targetTable || m.name === paramsFk.targetTable
    );
    const pkCol = targetModel ? pickPrimaryKeyColumn(targetModel) : "id";
    const qt = quotePgTable(paramsFk.targetTable);
    const mf = quotePgTable(paramsFk.matchField);
    const existing = await params.pool.query(
      `SELECT ${quotePgTable(pkCol)} AS pk FROM ${qt} WHERE ${mf} = $1 LIMIT 1`,
      [paramsFk.matchValue]
    );
    if (existing.rows[0]?.pk !== undefined) return existing.rows[0].pk;
    if (!paramsFk.allowCreate) {
      throw new ConnectorNativeValidationError(
        "FOREIGN_KEY_NOT_FOUND",
        `Referenced record "${String(paramsFk.matchValue)}" not found in ${paramsFk.targetTable}.`,
        422
      );
    }

    const rowToInsert: Record<string, unknown> = {
      [paramsFk.matchField]: paramsFk.matchValue,
      ...paramsFk.extraInsertFields,
    };
    if (targetModel) {
      for (const f of targetModel.fields) {
        if (f.isPrimaryKey || f.nullable || f.hasDefault) continue;
        if (rowToInsert[f.name] !== undefined) continue;
        if (f.name === "slug") rowToInsert[f.name] = sanitizeSlug(String(paramsFk.matchValue));
        else if (f.name === "name" || f.name === "full_name") rowToInsert[f.name] = String(paramsFk.matchValue);
        else if (f.name === "email") rowToInsert[f.name] = `${sanitizeSlug(String(paramsFk.matchValue))}@editorial.local`;
        else if (/^(created_at|updated_at)$/i.test(f.name)) rowToInsert[f.name] = new Date().toISOString();
      }
    }
    const cols = Object.keys(rowToInsert);
    const vals = cols.map((c) => rowToInsert[c]);
    const ph = cols.map((_, i) => `$${i + 1}`).join(", ");
    const ins = await params.pool.query(
      `INSERT INTO ${qt} (${cols.map(quotePgTable).join(", ")}) VALUES (${ph}) RETURNING ${quotePgTable(pkCol)} AS pk`,
      vals
    );
    return ins.rows[0]?.pk;
  }

  return {
    storageMode: "native",
    databaseType: "postgresql",
    ormAdapter: params.ormAdapter || "raw_sql",
    discoverSchema,
    validateMapping,
    previewMapping: validateMapping,
    setActiveMapping(m) {
      activeMapping = m;
    },
    getActiveMapping() {
      return activeMapping;
    },
    async healthCheck() {
      await params.pool.query("SELECT 1");
      return true;
    },
    ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
    ...(params.cacheRevalidator
      ? {
          async revalidateCache(req) {
            const r = await params.cacheRevalidator!(req);
            return {
              ok: true,
              revalidatedPaths: r.paths,
              revalidatedTags: r.tags,
            };
          },
        }
      : {}),
    async createArticle(input: ConnectorArticleCreateInput): Promise<ConnectorArticleRecord> {
      await ensureLinksTable();
      const existing = await this.findArticleByExternalId(input.externalArticleId);
      if (existing) return existing;

      const discovered = await discoverSchema();
      const mapping = normalizeMappingArg(input, activeMapping, discovered);
      const model = discovered.candidateModels.find((m) => m.tableName === mapping.targetTable);
      if (!model) {
        throw new ConnectorNativeValidationError(
          "TARGET_MODEL_NOT_FOUND",
          `Target model "${mapping.targetTable}" no longer exists in PostgreSQL database.`,
          409
        );
      }

      const sample = extractArticleSample(input);
      const validation = buildAndValidateNativePayload({
        model,
        allModels: discovered.candidateModels,
        mapping: mapping.fields,
        relationshipMapping: mapping.relationshipMapping,
        statusTranslations: mapping.statusTranslations,
        defaultValues: mapping.defaultValues,
        expectedSchemaHash: mapping.schemaVersionHash,
        sampleArticle: sample,
      });

      if (!validation.valid) {
        throw new ConnectorNativeValidationError(
          validation.requiredMissing.length > 0 ? "REQUIRED_TARGET_FIELD_UNMAPPED" : "MAPPING_VALIDATION_FAILED",
          validation.errors.join(" "),
          422,
          { validation }
        );
      }

      const row = { ...(validation.dryRunRecord || {}) };
      // Resolve FK placeholders before INSERT
      const rels = mapping.relationshipMapping || {};
      if (rels.author?.strategy === "lookup_or_create" && rels.author.foreignKeyField && rels.author.targetTable) {
        const mf = rels.author.matchField || "name";
        const mv =
          mf === "email"
            ? rels.author.defaultAuthorEmail || "editorial@growaimaster.com"
            : rels.author.defaultAuthorName || String(sample.authorName || "GrowAImaster Editorial");
        row[rels.author.foreignKeyField] = await resolvePgFk({
          targetTable: rels.author.targetTable,
          matchField: mf,
          matchValue: mv,
          extraInsertFields: {
            ...(rels.author.payloadFields?.nameField
              ? { [rels.author.payloadFields.nameField]: rels.author.defaultAuthorName || "GrowAImaster Editorial" }
              : {}),
          },
          models: discovered.candidateModels,
          allowCreate: true,
        });
      }
      if (rels.category?.strategy === "lookup_or_create" && rels.category.foreignKeyField && rels.category.targetTable) {
        const catName = rels.category.defaultCategoryName || String(sample.categoryName || "Guides");
        const mf = rels.category.matchField || "slug";
        row[rels.category.foreignKeyField] = await resolvePgFk({
          targetTable: rels.category.targetTable,
          matchField: mf,
          matchValue: mf === "slug" ? sanitizeSlug(catName) : catName,
          extraInsertFields: { name: catName, slug: sanitizeSlug(catName) },
          models: discovered.candidateModels,
          allowCreate: rels.category.allowCreate !== false,
        });
      }

      // Auto-resolve slug collision on target table
      const slugCol = findMappedTarget(mapping.fields, "slug");
      let finalSlug = sanitizeSlug(input.slug || input.title);
      if (slugCol && row[slugCol]) {
        const baseSlug = sanitizeSlug(String(row[slugCol]));
        let candidateSlug = baseSlug;
        for (let suffix = 2; suffix <= 15; suffix += 1) {
          const check = await params.pool.query(
            `SELECT 1 FROM ${quotePgTable(model.tableName)} WHERE ${quotePgTable(slugCol)} = $1 LIMIT 1`,
            [candidateSlug]
          );
          if (check.rows.length === 0) break;
          candidateSlug = `${baseSlug}-${suffix}`;
        }
        finalSlug = candidateSlug;
        row[slugCol] = finalSlug;
      }

      // Prepare SQL values (stringify JSON/array safely per PG type)
      const fieldMap = new Map(model.fields.map((f) => [f.name, f]));
      const cols = Object.keys(row);
      const vals = cols.map((c) => {
        const f = fieldMap.get(c);
        const v = row[c];
        if (f?.dataType === "json" && v !== null && typeof v !== "string") {
          return JSON.stringify(v);
        }
        return v;
      });
      const pkCol = pickPrimaryKeyColumn(model);
      const placeholders = cols.map((c, idx) => {
        const f = fieldMap.get(c);
        return f?.dataType === "json" ? `$${idx + 1}::jsonb` : `$${idx + 1}`;
      });

      const inserted = await params.pool.query(
        `INSERT INTO ${quotePgTable(model.tableName)} (${cols.map(quotePgTable).join(", ")})
         VALUES (${placeholders.join(", ")})
         RETURNING *`,
        vals
      );
      const savedRow = inserted.rows[0] || row;
      const nativeId = String(savedRow[pkCol] ?? crypto.randomUUID());

      // Handle Many-to-Many Tags if configured
      if (
        rels.tags?.strategy === "many_to_many" &&
        rels.tags.joinTable &&
        rels.tags.targetTable &&
        rels.tags.localKey &&
        rels.tags.foreignKey &&
        Array.isArray(input.tags)
      ) {
        for (const tag of input.tags.slice(0, 15)) {
          const tagSlug = sanitizeSlug(tag);
          const tagId = await resolvePgFk({
            targetTable: rels.tags.targetTable,
            matchField: rels.tags.tagSlugField || "slug",
            matchValue: tagSlug,
            extraInsertFields: {
              [rels.tags.tagNameField || "name"]: tag,
              [rels.tags.tagSlugField || "slug"]: tagSlug,
            },
            models: discovered.candidateModels,
            allowCreate: rels.tags.allowCreate !== false,
          });
          await params.pool.query(
            `INSERT INTO ${quotePgTable(rels.tags.joinTable)} (${quotePgTable(rels.tags.localKey)}, ${quotePgTable(rels.tags.foreignKey)})
             VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [savedRow[pkCol], tagId]
          );
        }
      }

      await params.pool.query(
        `INSERT INTO ${quotePgTable(linksTable)} (external_article_id, target_table, native_record_id, slug, mapping_version_hash, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (external_article_id) DO UPDATE SET
           target_table = EXCLUDED.target_table,
           native_record_id = EXCLUDED.native_record_id,
           slug = EXCLUDED.slug,
           mapping_version_hash = EXCLUDED.mapping_version_hash,
           updated_at = NOW()`,
        [input.externalArticleId, model.tableName, nativeId, finalSlug, validation.schemaVersionHash]
      );

      activeMapping = mapping;
      return buildReverseRowReader({
        row: { ...savedRow, ...(slugCol ? { [slugCol]: finalSlug } : {}) },
        nativeId,
        externalArticleId: input.externalArticleId,
        mapping,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
      await ensureLinksTable();
      const linkRes = await params.pool.query<{ target_table: string; native_record_id: string }>(
        `SELECT target_table, native_record_id FROM ${quotePgTable(linksTable)} WHERE external_article_id = $1 LIMIT 1`,
        [externalArticleId]
      );
      const link = linkRes.rows[0];
      if (!link) return null;
      const models = await introspectPgModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const pkCol = pickPrimaryKeyColumn(model);
      const res = await params.pool.query(
        `SELECT * FROM ${quotePgTable(model.tableName)} WHERE ${quotePgTable(pkCol)}::text = $1 LIMIT 1`,
        [link.native_record_id]
      );
      if (!res.rows[0]) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, models).fields,
      };
      return buildReverseRowReader({
        row: res.rows[0],
        nativeId: link.native_record_id,
        externalArticleId,
        mapping: mapCfg,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async getArticleStatus(externalArticleId: string) {
      return this.findArticleByExternalId(externalArticleId);
    },

    async updateArticle(
      externalArticleId: string,
      patch: ConnectorArticlePatchInput
    ): Promise<ConnectorArticleRecord | null> {
      await ensureLinksTable();
      const linkRes = await params.pool.query<{ target_table: string; native_record_id: string }>(
        `SELECT target_table, native_record_id FROM ${quotePgTable(linksTable)} WHERE external_article_id = $1 LIMIT 1`,
        [externalArticleId]
      );
      const link = linkRes.rows[0];
      if (!link) return null;
      const discovered = await discoverSchema();
      const model = discovered.candidateModels.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, discovered.candidateModels).fields,
        statusTranslations: discovered.suggestedStatusTranslations,
      };
      const pkCol = pickPrimaryKeyColumn(model);
      const fieldMap = new Map(model.fields.map((f) => [f.name, f]));

      const patchMap: Record<string, unknown> = {};
      const assign = (canon: string, val: unknown) => {
        if (val === undefined) return;
        const col = findMappedTarget(mapCfg.fields, canon);
        if (!col || !fieldMap.has(col)) return;
        patchMap[col] = canon === "slug" && typeof val === "string" ? sanitizeSlug(val) : val;
      };
      assign("title", patch.title);
      assign("slug", patch.slug);
      assign("excerpt", patch.excerpt);
      assign("contentHtml", patch.sanitizedHtml || patch.contentHtml);
      assign("contentMarkdown", patch.contentMarkdown);
      assign("seoTitle", patch.seoTitle);
      assign("seoDescription", patch.seoDescription);
      assign("featuredImageUrl", patch.storedFeaturedImageUrl ?? patch.featuredImage?.url);
      if (patch.status) {
        const mappedStatus =
          mapCfg.statusTranslations && patch.status in mapCfg.statusTranslations
            ? mapCfg.statusTranslations[patch.status]
            : patch.status;
        assign("status", mappedStatus);
      }

      const updCol = findMappedTarget(mapCfg.fields, "updatedAt");
      if (updCol && fieldMap.has(updCol)) patchMap[updCol] = new Date().toISOString();

      const cols = Object.keys(patchMap);
      if (cols.length === 0) return this.findArticleByExternalId(externalArticleId);
      const sets = cols.map((c, idx) => {
        const f = fieldMap.get(c);
        return `${quotePgTable(c)} = $${idx + 2}${f?.dataType === "json" ? "::jsonb" : ""}`;
      });
      const vals = cols.map((c) => {
        const f = fieldMap.get(c);
        const v = patchMap[c];
        return f?.dataType === "json" && typeof v !== "string" ? JSON.stringify(v) : v;
      });

      const updated = await params.pool.query(
        `UPDATE ${quotePgTable(model.tableName)} SET ${sets.join(", ")} WHERE ${quotePgTable(pkCol)}::text = $1 RETURNING *`,
        [link.native_record_id, ...vals]
      );
      if (!updated.rows[0]) return null;
      return buildReverseRowReader({
        row: updated.rows[0],
        nativeId: link.native_record_id,
        externalArticleId,
        mapping: mapCfg,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async deleteArticle(externalArticleId: string): Promise<boolean> {
      await ensureLinksTable();
      const linkRes = await params.pool.query<{ target_table: string; native_record_id: string }>(
        `SELECT target_table, native_record_id FROM ${quotePgTable(linksTable)} WHERE external_article_id = $1 LIMIT 1`,
        [externalArticleId]
      );
      const link = linkRes.rows[0];
      if (!link) return false;
      const models = await introspectPgModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (model) {
        const pkCol = pickPrimaryKeyColumn(model);
        await params.pool.query(
          `DELETE FROM ${quotePgTable(model.tableName)} WHERE ${quotePgTable(pkCol)}::text = $1`,
          [link.native_record_id]
        );
      }
      await params.pool.query(
        `DELETE FROM ${quotePgTable(linksTable)} WHERE external_article_id = $1`,
        [externalArticleId]
      );
      return true;
    },
  };
}

// ============================================================================
// 2. SQLITE NATIVE BLOG ADAPTER (sqlite_master + PRAGMA introspection)
// ============================================================================

export interface SqliteDbExecutor {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close?(): void;
}

export function openNodeSqliteDatabase(dbPath: string): SqliteDbExecutor {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const mod = getBuiltin?.("node:sqlite") as
    | { DatabaseSync?: new (filePath: string) => SqliteDbExecutor }
    | undefined;
  if (!mod?.DatabaseSync) {
    throw new Error("Built-in node:sqlite requires Node.js >= 22.5.");
  }
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  return new mod.DatabaseSync(dbPath);
}

export function createSqliteNativeBlogAdapter(params: {
  db?: SqliteDbExecutor;
  dbPath?: string;
  siteUrl: string;
  blogBasePath?: string;
  blogUrlStructure?: string;
  ormAdapter?: string;
  linksTable?: string;
  defaultMapping?: ActiveMappingConfig | null;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
  cacheRevalidator?: (req: { paths: string[]; tags: string[]; slug?: string }) => Promise<{ paths: string[]; tags: string[] }>;
}): NativeSchemaCapableAdapter {
  const sqlite = params.db || openNodeSqliteDatabase(params.dbPath || ":memory:");
  const linksTable = safeIdent(params.linksTable || "gwa_native_article_links");
  const blogBasePath = `/${(params.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
  let activeMapping: ActiveMappingConfig | null = params.defaultMapping || null;

  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS ${quoteSqliteIdent(linksTable)} (
      external_article_id TEXT PRIMARY KEY,
      target_table TEXT NOT NULL,
      native_record_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      mapping_version_hash TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  function introspectSqliteModels(): GwaSchemaModel[] {
    const tables = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as Array<{ name: string }>;

    const models: GwaSchemaModel[] = tables.map((t) => {
      const cols = sqlite.prepare(`PRAGMA table_info(${quoteSqliteIdent(t.name)})`).all() as Array<{
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
        pk: number;
      }>;
      const fks = sqlite.prepare(`PRAGMA foreign_key_list(${quoteSqliteIdent(t.name)})`).all() as Array<{
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string;
      }>;
      const indexes = sqlite.prepare(`PRAGMA index_list(${quoteSqliteIdent(t.name)})`).all() as Array<{
        name: string;
        unique: number;
      }>;
      const uniqueCols = new Set<string>();
      for (const idx of indexes) {
        if (!idx.unique) continue;
        const idxInfo = sqlite.prepare(`PRAGMA index_info(${quoteSqliteIdent(idx.name)})`).all() as Array<{
          name: string;
        }>;
        if (idxInfo.length === 1 && idxInfo[0]?.name) uniqueCols.add(idxInfo[0].name);
      }

      const fkByCol = new Map<string, GwaSchemaField["foreignKey"]>();
      const rels: GwaSchemaRelationship[] = [];
      for (const fk of fks) {
        fkByCol.set(fk.from, {
          targetTable: fk.table,
          targetColumn: fk.to || "id",
          relationType: "many_to_one",
        });
        rels.push({
          name: fk.table,
          relationType: "belongsTo",
          localField: fk.from,
          targetModel: fk.table,
          targetTable: fk.table,
          foreignKeyColumn: fk.from,
        });
      }

      const fields: GwaSchemaField[] = cols.map((c) => {
        const rawT = c.type || "TEXT";
        const isAutoIntPk = c.pk > 0 && /int/i.test(rawT);
        return {
          name: c.name,
          dbColumn: c.name,
          dataType: mapSqlTypeToCanonical(rawT),
          rawType: rawT,
          nullable: c.notnull === 0 && c.pk === 0,
          hasDefault: c.dflt_value !== null || isAutoIntPk,
          defaultValue: c.dflt_value ?? undefined,
          isPrimaryKey: c.pk > 0,
          isUnique: c.pk > 0 || uniqueCols.has(c.name),
          foreignKey: fkByCol.get(c.name) || null,
        };
      });

      return {
        name: t.name,
        tableName: t.name,
        confidenceScore: 0,
        matchedSignals: [],
        fields,
        relationships: rels,
      };
    });

    return scoreAndRankBlogModels(models);
  }

  function resolveSqliteFk(paramsFk: {
    targetTable: string;
    matchField: string;
    matchValue: unknown;
    extraInsertFields: Record<string, unknown>;
    models: GwaSchemaModel[];
    allowCreate: boolean;
  }): unknown {
    const model = paramsFk.models.find((m) => m.tableName === paramsFk.targetTable);
    const pkCol = model ? pickPrimaryKeyColumn(model) : "id";
    const row = sqlite
      .prepare(
        `SELECT ${quoteSqliteIdent(pkCol)} AS pk FROM ${quoteSqliteIdent(paramsFk.targetTable)} WHERE ${quoteSqliteIdent(paramsFk.matchField)} = ? LIMIT 1`
      )
      .get(paramsFk.matchValue as never);
    if (row?.pk !== undefined) return row.pk;
    if (!paramsFk.allowCreate) {
      throw new ConnectorNativeValidationError(
        "FOREIGN_KEY_NOT_FOUND",
        `Referenced record "${String(paramsFk.matchValue)}" not found in ${paramsFk.targetTable}.`,
        422
      );
    }

    const toInsert: Record<string, unknown> = {
      [paramsFk.matchField]: paramsFk.matchValue,
      ...paramsFk.extraInsertFields,
    };
    if (model) {
      for (const f of model.fields) {
        if (f.isPrimaryKey || f.nullable || f.hasDefault) continue;
        if (toInsert[f.name] !== undefined) continue;
        if (f.name === "slug") toInsert[f.name] = sanitizeSlug(String(paramsFk.matchValue));
        else if (f.name === "name" || f.name === "full_name") toInsert[f.name] = String(paramsFk.matchValue);
        else if (f.name === "email") toInsert[f.name] = `${sanitizeSlug(String(paramsFk.matchValue))}@editorial.local`;
        else if (/^(created_at|updated_at)$/i.test(f.name)) toInsert[f.name] = new Date().toISOString();
      }
      if (model.fields.some((f) => f.isPrimaryKey && f.dataType === "uuid") && toInsert[pkCol] === undefined) {
        toInsert[pkCol] = crypto.randomUUID();
      }
    }
    const cols = Object.keys(toInsert);
    const vals = cols.map((c) => (typeof toInsert[c] === "boolean" ? (toInsert[c] ? 1 : 0) : toInsert[c]));
    const ins = sqlite
      .prepare(
        `INSERT INTO ${quoteSqliteIdent(paramsFk.targetTable)} (${cols.map(quoteSqliteIdent).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
      )
      .run(...(vals as never[]));
    return toInsert[pkCol] ?? Number(ins.lastInsertRowid);
  }

  async function discoverSchema(): Promise<GwaSchemaDiscoveryResponse> {
    const ranked = introspectSqliteModels();
    const top = ranked.find((m) => m.confidenceScore >= 25) || ranked[0] || null;
    const suggestion = top ? suggestFieldMapping(top, ranked) : null;
    return {
      ok: true,
      storageMode: "native",
      databaseType: "sqlite",
      ormAdapter: params.ormAdapter || "sqlite",
      schemaVersionHash: computeSchemaVersionHash(ranked),
      candidateModels: ranked,
      recommendedModel: top ? top.tableName : null,
      suggestedMapping: suggestion
        ? {
            mappingMode: "auto",
            targetModel: suggestion.targetModel,
            targetTable: suggestion.targetTable,
            schemaVersionHash: suggestion.schemaVersionHash,
            confidenceScore: suggestion.confidenceScore,
            fields: suggestion.fields,
            statusTranslations: suggestion.statusTranslations,
            defaultValues: suggestion.defaultValues,
            relationshipMapping: suggestion.relationshipMapping,
          }
        : null,
      suggestedRelationships: suggestion?.relationshipMapping,
      suggestedStatusTranslations: suggestion?.statusTranslations,
      discoveredAt: new Date().toISOString(),
    };
  }

  async function validateMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse> {
    const models = introspectSqliteModels();
    const target = models.find((m) => m.tableName === req.targetModel || m.name === req.targetModel);
    if (!target) {
      return {
        ok: false,
        valid: false,
        targetModel: req.targetModel,
        schemaVersionHash: computeSchemaVersionHash(models),
        driftDetected: true,
        requiredMissing: [],
        typeMismatches: [],
        fkIssues: [],
        errors: [`Target table "${req.targetModel}" does not exist in SQLite schema.`],
        warnings: [],
      };
    }
    return buildAndValidateNativePayload({
      model: target,
      allModels: models,
      mapping: req.mapping || (req as { fields?: typeof req.mapping }).fields || {},
      relationshipMapping: req.relationshipMapping,
      statusTranslations: req.statusTranslations,
      defaultValues: req.defaultValues,
      expectedSchemaHash: req.schemaVersionHash,
      sampleArticle: req.sampleArticle,
    });
  }

  return {
    storageMode: "native",
    databaseType: "sqlite",
    ormAdapter: params.ormAdapter || "sqlite",
    discoverSchema,
    validateMapping,
    previewMapping: validateMapping,
    setActiveMapping(m) {
      activeMapping = m;
    },
    getActiveMapping() {
      return activeMapping;
    },
    async healthCheck() {
      sqlite.prepare("SELECT 1 AS ok").get();
      return true;
    },
    ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
    ...(params.cacheRevalidator
      ? {
          async revalidateCache(req) {
            const r = await params.cacheRevalidator!(req);
            return {
              ok: true,
              revalidatedPaths: r.paths,
              revalidatedTags: r.tags,
            };
          },
        }
      : {}),
    async createArticle(input: ConnectorArticleCreateInput): Promise<ConnectorArticleRecord> {
      const existing = await this.findArticleByExternalId(input.externalArticleId);
      if (existing) return existing;
      const discovered = await discoverSchema();
      const mapping = normalizeMappingArg(input, activeMapping, discovered);
      const model = discovered.candidateModels.find((m) => m.tableName === mapping.targetTable);
      if (!model) {
        throw new ConnectorNativeValidationError(
          "TARGET_MODEL_NOT_FOUND",
          `Target model "${mapping.targetTable}" no longer exists in SQLite database.`,
          409
        );
      }

      const sample = extractArticleSample(input);
      const validation = buildAndValidateNativePayload({
        model,
        allModels: discovered.candidateModels,
        mapping: mapping.fields,
        relationshipMapping: mapping.relationshipMapping,
        statusTranslations: mapping.statusTranslations,
        defaultValues: mapping.defaultValues,
        expectedSchemaHash: mapping.schemaVersionHash,
        sampleArticle: sample,
      });
      if (!validation.valid) {
        throw new ConnectorNativeValidationError(
          validation.requiredMissing.length > 0 ? "REQUIRED_TARGET_FIELD_UNMAPPED" : "MAPPING_VALIDATION_FAILED",
          validation.errors.join(" "),
          422,
          { validation }
        );
      }

      const row = { ...(validation.dryRunRecord || {}) };
      const rels = mapping.relationshipMapping || {};
      if (rels.author?.strategy === "lookup_or_create" && rels.author.foreignKeyField && rels.author.targetTable) {
        const mf = rels.author.matchField || "name";
        const mv =
          mf === "email"
            ? rels.author.defaultAuthorEmail || "editorial@growaimaster.com"
            : rels.author.defaultAuthorName || String(sample.authorName || "GrowAImaster Editorial");
        row[rels.author.foreignKeyField] = resolveSqliteFk({
          targetTable: rels.author.targetTable,
          matchField: mf,
          matchValue: mv,
          extraInsertFields: {},
          models: discovered.candidateModels,
          allowCreate: true,
        });
      }
      if (rels.category?.strategy === "lookup_or_create" && rels.category.foreignKeyField && rels.category.targetTable) {
        const catName = rels.category.defaultCategoryName || String(sample.categoryName || "Guides");
        const mf = rels.category.matchField || "slug";
        row[rels.category.foreignKeyField] = resolveSqliteFk({
          targetTable: rels.category.targetTable,
          matchField: mf,
          matchValue: mf === "slug" ? sanitizeSlug(catName) : catName,
          extraInsertFields: { name: catName, slug: sanitizeSlug(catName) },
          models: discovered.candidateModels,
          allowCreate: rels.category.allowCreate !== false,
        });
      }

      const slugCol = findMappedTarget(mapping.fields, "slug");
      let finalSlug = sanitizeSlug(input.slug || input.title);
      if (slugCol && row[slugCol]) {
        const baseSlug = sanitizeSlug(String(row[slugCol]));
        let cand = baseSlug;
        for (let suffix = 2; suffix <= 15; suffix += 1) {
          const hit = sqlite
            .prepare(`SELECT 1 FROM ${quoteSqliteIdent(model.tableName)} WHERE ${quoteSqliteIdent(slugCol)} = ? LIMIT 1`)
            .get(cand as never);
          if (!hit) break;
          cand = `${baseSlug}-${suffix}`;
        }
        finalSlug = cand;
        row[slugCol] = finalSlug;
      }

      const pkCol = pickPrimaryKeyColumn(model);
      const pkField = model.fields.find((f) => f.name === pkCol);
      if (pkField && (pkField.dataType === "uuid" || pkField.dataType === "string") && !pkField.hasDefault && row[pkCol] === undefined) {
        row[pkCol] = crypto.randomUUID();
      }

      const cols = Object.keys(row);
      const vals = cols.map((c) => {
        const v = row[c];
        if (typeof v === "boolean") return v ? 1 : 0;
        if (v !== null && typeof v === "object") return JSON.stringify(v);
        return v;
      });
      const res = sqlite
        .prepare(
          `INSERT INTO ${quoteSqliteIdent(model.tableName)} (${cols.map(quoteSqliteIdent).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
        )
        .run(...(vals as never[]));

      const nativeId = String(row[pkCol] ?? res.lastInsertRowid);
      const savedRow =
        sqlite
          .prepare(`SELECT * FROM ${quoteSqliteIdent(model.tableName)} WHERE ${quoteSqliteIdent(pkCol)} = ? LIMIT 1`)
          .get(nativeId as never) || { ...row, [pkCol]: nativeId };

      if (
        rels.tags?.strategy === "many_to_many" &&
        rels.tags.joinTable &&
        rels.tags.targetTable &&
        rels.tags.localKey &&
        rels.tags.foreignKey &&
        Array.isArray(input.tags)
      ) {
        for (const tag of input.tags.slice(0, 15)) {
          const tagSlug = sanitizeSlug(tag);
          const tagId = resolveSqliteFk({
            targetTable: rels.tags.targetTable,
            matchField: rels.tags.tagSlugField || "slug",
            matchValue: tagSlug,
            extraInsertFields: {
              [rels.tags.tagNameField || "name"]: tag,
              [rels.tags.tagSlugField || "slug"]: tagSlug,
            },
            models: discovered.candidateModels,
            allowCreate: rels.tags.allowCreate !== false,
          });
          sqlite
            .prepare(
              `INSERT OR IGNORE INTO ${quoteSqliteIdent(rels.tags.joinTable)} (${quoteSqliteIdent(rels.tags.localKey)}, ${quoteSqliteIdent(rels.tags.foreignKey)}) VALUES (?, ?)`
            )
            .run(nativeId as never, tagId as never);
        }
      }

      sqlite
        .prepare(
          `INSERT INTO ${quoteSqliteIdent(linksTable)} (external_article_id, target_table, native_record_id, slug, mapping_version_hash, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(external_article_id) DO UPDATE SET
             target_table = excluded.target_table,
             native_record_id = excluded.native_record_id,
             slug = excluded.slug,
             mapping_version_hash = excluded.mapping_version_hash,
             updated_at = excluded.updated_at`
        )
        .run(
          input.externalArticleId,
          model.tableName,
          nativeId,
          finalSlug,
          validation.schemaVersionHash,
          new Date().toISOString()
        );

      activeMapping = mapping;
      return buildReverseRowReader({
        row: savedRow,
        nativeId,
        externalArticleId: input.externalArticleId,
        mapping,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
      const link = sqlite
        .prepare(`SELECT target_table, native_record_id FROM ${quoteSqliteIdent(linksTable)} WHERE external_article_id = ? LIMIT 1`)
        .get(externalArticleId) as { target_table: string; native_record_id: string } | undefined;
      if (!link) return null;
      const models = introspectSqliteModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const pkCol = pickPrimaryKeyColumn(model);
      const row = sqlite
        .prepare(`SELECT * FROM ${quoteSqliteIdent(model.tableName)} WHERE CAST(${quoteSqliteIdent(pkCol)} AS TEXT) = ? LIMIT 1`)
        .get(link.native_record_id);
      if (!row) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, models).fields,
      };
      return buildReverseRowReader({
        row,
        nativeId: link.native_record_id,
        externalArticleId,
        mapping: mapCfg,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async getArticleStatus(externalArticleId: string) {
      return this.findArticleByExternalId(externalArticleId);
    },

    async updateArticle(
      externalArticleId: string,
      patch: ConnectorArticlePatchInput
    ): Promise<ConnectorArticleRecord | null> {
      const link = sqlite
        .prepare(`SELECT target_table, native_record_id FROM ${quoteSqliteIdent(linksTable)} WHERE external_article_id = ? LIMIT 1`)
        .get(externalArticleId) as { target_table: string; native_record_id: string } | undefined;
      if (!link) return null;
      const discovered = await discoverSchema();
      const model = discovered.candidateModels.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, discovered.candidateModels).fields,
        statusTranslations: discovered.suggestedStatusTranslations,
      };
      const pkCol = pickPrimaryKeyColumn(model);
      const fieldMap = new Map(model.fields.map((f) => [f.name, f]));

      const patchMap: Record<string, unknown> = {};
      const assign = (canon: string, val: unknown) => {
        if (val === undefined) return;
        const col = findMappedTarget(mapCfg.fields, canon);
        if (!col || !fieldMap.has(col)) return;
        patchMap[col] = canon === "slug" && typeof val === "string" ? sanitizeSlug(val) : val;
      };
      assign("title", patch.title);
      assign("slug", patch.slug);
      assign("excerpt", patch.excerpt);
      assign("contentHtml", patch.sanitizedHtml || patch.contentHtml);
      assign("contentMarkdown", patch.contentMarkdown);
      assign("seoTitle", patch.seoTitle);
      assign("seoDescription", patch.seoDescription);
      assign("featuredImageUrl", patch.storedFeaturedImageUrl ?? patch.featuredImage?.url);
      if (patch.status) {
        const mappedStatus =
          mapCfg.statusTranslations && patch.status in mapCfg.statusTranslations
            ? mapCfg.statusTranslations[patch.status]
            : patch.status;
        assign("status", typeof mappedStatus === "boolean" ? (mappedStatus ? 1 : 0) : mappedStatus);
      }

      const cols = Object.keys(patchMap);
      if (cols.length === 0) return this.findArticleByExternalId(externalArticleId);
      const sets = cols.map((c) => `${quoteSqliteIdent(c)} = ?`);
      const vals = cols.map((c) =>
        typeof patchMap[c] === "boolean"
          ? patchMap[c]
            ? 1
            : 0
          : patchMap[c] !== null && typeof patchMap[c] === "object"
            ? JSON.stringify(patchMap[c])
            : patchMap[c]
      );
      sqlite
        .prepare(
          `UPDATE ${quoteSqliteIdent(model.tableName)} SET ${sets.join(", ")} WHERE CAST(${quoteSqliteIdent(pkCol)} AS TEXT) = ?`
        )
        .run(...(vals as never[]), link.native_record_id);
      return this.findArticleByExternalId(externalArticleId);
    },

    async deleteArticle(externalArticleId: string): Promise<boolean> {
      const link = sqlite
        .prepare(`SELECT target_table, native_record_id FROM ${quoteSqliteIdent(linksTable)} WHERE external_article_id = ? LIMIT 1`)
        .get(externalArticleId) as { target_table: string; native_record_id: string } | undefined;
      if (!link) return false;
      const models = introspectSqliteModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (model) {
        const pkCol = pickPrimaryKeyColumn(model);
        sqlite
          .prepare(`DELETE FROM ${quoteSqliteIdent(model.tableName)} WHERE CAST(${quoteSqliteIdent(pkCol)} AS TEXT) = ?`)
          .run(link.native_record_id);
      }
      sqlite.prepare(`DELETE FROM ${quoteSqliteIdent(linksTable)} WHERE external_article_id = ?`).run(externalArticleId);
      return true;
    },
  };
}

// ============================================================================
// 3. MYSQL / MARIADB NATIVE BLOG ADAPTER (information_schema + mysql2 compatible)
// ============================================================================

export interface MysqlQueryLike {
  query: (sql: string, params?: unknown[]) => Promise<[Array<Record<string, unknown>>, unknown]>;
}

export function createMysqlNativeBlogAdapter(params: {
  pool: MysqlQueryLike;
  databaseName: string;
  dialect?: "mysql" | "mariadb";
  siteUrl: string;
  blogBasePath?: string;
  blogUrlStructure?: string;
  ormAdapter?: string;
  linksTable?: string;
  defaultMapping?: ActiveMappingConfig | null;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
  cacheRevalidator?: (req: { paths: string[]; tags: string[]; slug?: string }) => Promise<{ paths: string[]; tags: string[] }>;
}): NativeSchemaCapableAdapter {
  const linksTable = safeIdent(params.linksTable || "gwa_native_article_links");
  const blogBasePath = `/${(params.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
  let activeMapping: ActiveMappingConfig | null = params.defaultMapping || null;
  let linksEnsured = false;

  async function ensureLinksTable() {
    if (linksEnsured) return;
    await params.pool.query(`
      CREATE TABLE IF NOT EXISTS ${quoteMysqlTable(linksTable)} (
        external_article_id VARCHAR(191) PRIMARY KEY,
        target_table VARCHAR(191) NOT NULL,
        native_record_id VARCHAR(191) NOT NULL,
        slug VARCHAR(255) NOT NULL,
        mapping_version_hash VARCHAR(128) NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    linksEnsured = true;
  }

  async function introspectMysqlModels(): Promise<GwaSchemaModel[]> {
    const [tables] = await params.pool.query(
      `SELECT TABLE_NAME AS table_name, TABLE_ROWS AS row_count
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`,
      [params.databaseName]
    );
    const [cols] = await params.pool.query(
      `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, DATA_TYPE AS data_type,
              COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default,
              COLUMN_KEY AS column_key, EXTRA AS extra, CHARACTER_MAXIMUM_LENGTH AS max_len
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [params.databaseName]
    );
    const [fks] = await params.pool.query(
      `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
              REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_col
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [params.databaseName]
    );

    const fkMap = new Map<string, GwaSchemaField["foreignKey"]>();
    const relsMap = new Map<string, GwaSchemaRelationship[]>();
    for (const fk of fks) {
      const k = `${String(fk.table_name)}.${String(fk.column_name)}`;
      fkMap.set(k, {
        targetTable: String(fk.ref_table),
        targetColumn: String(fk.ref_col || "id"),
        relationType: "many_to_one",
      });
      const rList = relsMap.get(String(fk.table_name)) || [];
      rList.push({
        name: String(fk.ref_table),
        relationType: "belongsTo",
        localField: String(fk.column_name),
        targetModel: String(fk.ref_table),
        targetTable: String(fk.ref_table),
        foreignKeyColumn: String(fk.column_name),
      });
      relsMap.set(String(fk.table_name), rList);
    }

    const colsByTable = new Map<string, GwaSchemaField[]>();
    for (const c of cols) {
      const tName = String(c.table_name);
      const colName = String(c.column_name);
      const colType = String(c.column_type || c.data_type || "varchar");
      let enumValues: string[] | undefined;
      if (/^enum\(/i.test(colType)) {
        enumValues = Array.from(colType.matchAll(/'([^']+)'/g)).map((m) => m[1]);
      }
      const autoInc = String(c.extra || "").toLowerCase().includes("auto_increment");
      const f: GwaSchemaField = {
        name: colName,
        dbColumn: colName,
        dataType: enumValues ? "string" : mapSqlTypeToCanonical(colType),
        rawType: colType,
        nullable: String(c.is_nullable).toUpperCase() === "YES",
        hasDefault: c.column_default !== null || autoInc,
        defaultValue: c.column_default ?? undefined,
        isPrimaryKey: String(c.column_key) === "PRI",
        isUnique: String(c.column_key) === "PRI" || String(c.column_key) === "UNI",
        maxLength: c.max_len ? Number(c.max_len) : null,
        ...(enumValues ? { enumValues } : {}),
        foreignKey: fkMap.get(`${tName}.${colName}`) || null,
      };
      const arr = colsByTable.get(tName) || [];
      arr.push(f);
      colsByTable.set(tName, arr);
    }

    return scoreAndRankBlogModels(
      tables.map((t) => ({
        name: String(t.table_name),
        tableName: String(t.table_name),
        confidenceScore: 0,
        matchedSignals: [],
        rowCountEstimate: t.row_count ? Number(t.row_count) : null,
        fields: colsByTable.get(String(t.table_name)) || [],
        relationships: relsMap.get(String(t.table_name)) || [],
      }))
    );
  }

  async function discoverSchema(): Promise<GwaSchemaDiscoveryResponse> {
    const ranked = await introspectMysqlModels();
    const top = ranked.find((m) => m.confidenceScore >= 25) || ranked[0] || null;
    const suggestion = top ? suggestFieldMapping(top, ranked) : null;
    return {
      ok: true,
      storageMode: "native",
      databaseType: params.dialect || "mysql",
      ormAdapter: params.ormAdapter || "raw_sql",
      schemaVersionHash: computeSchemaVersionHash(ranked),
      candidateModels: ranked,
      recommendedModel: top ? top.tableName : null,
      suggestedMapping: suggestion
        ? {
            mappingMode: "auto",
            targetModel: suggestion.targetModel,
            targetTable: suggestion.targetTable,
            schemaVersionHash: suggestion.schemaVersionHash,
            confidenceScore: suggestion.confidenceScore,
            fields: suggestion.fields,
            statusTranslations: suggestion.statusTranslations,
            defaultValues: suggestion.defaultValues,
            relationshipMapping: suggestion.relationshipMapping,
          }
        : null,
      suggestedRelationships: suggestion?.relationshipMapping,
      suggestedStatusTranslations: suggestion?.statusTranslations,
      discoveredAt: new Date().toISOString(),
    };
  }

  async function validateMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse> {
    const models = await introspectMysqlModels();
    const target = models.find((m) => m.tableName === req.targetModel || m.name === req.targetModel);
    if (!target) {
      return {
        ok: false,
        valid: false,
        targetModel: req.targetModel,
        schemaVersionHash: computeSchemaVersionHash(models),
        driftDetected: true,
        requiredMissing: [],
        typeMismatches: [],
        fkIssues: [],
        errors: [`Target table "${req.targetModel}" does not exist in MySQL database.`],
        warnings: [],
      };
    }
    return buildAndValidateNativePayload({
      model: target,
      allModels: models,
      mapping: req.mapping || (req as { fields?: typeof req.mapping }).fields || {},
      relationshipMapping: req.relationshipMapping,
      statusTranslations: req.statusTranslations,
      defaultValues: req.defaultValues,
      expectedSchemaHash: req.schemaVersionHash,
      sampleArticle: req.sampleArticle,
    });
  }

  return {
    storageMode: "native",
    databaseType: params.dialect || "mysql",
    ormAdapter: params.ormAdapter || "raw_sql",
    discoverSchema,
    validateMapping,
    previewMapping: validateMapping,
    setActiveMapping(m) {
      activeMapping = m;
    },
    getActiveMapping() {
      return activeMapping;
    },
    async healthCheck() {
      await params.pool.query("SELECT 1");
      return true;
    },
    ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
    ...(params.cacheRevalidator
      ? {
          async revalidateCache(req) {
            const r = await params.cacheRevalidator!(req);
            return {
              ok: true,
              revalidatedPaths: r.paths,
              revalidatedTags: r.tags,
            };
          },
        }
      : {}),
    async createArticle(input: ConnectorArticleCreateInput): Promise<ConnectorArticleRecord> {
      await ensureLinksTable();
      const existing = await this.findArticleByExternalId(input.externalArticleId);
      if (existing) return existing;
      const discovered = await discoverSchema();
      const mapping = normalizeMappingArg(input, activeMapping, discovered);
      const model = discovered.candidateModels.find((m) => m.tableName === mapping.targetTable);
      if (!model) {
        throw new ConnectorNativeValidationError("TARGET_MODEL_NOT_FOUND", `Table "${mapping.targetTable}" not found.`, 409);
      }

      const sample = extractArticleSample(input);
      const validation = buildAndValidateNativePayload({
        model,
        allModels: discovered.candidateModels,
        mapping: mapping.fields,
        relationshipMapping: mapping.relationshipMapping,
        statusTranslations: mapping.statusTranslations,
        defaultValues: mapping.defaultValues,
        expectedSchemaHash: mapping.schemaVersionHash,
        sampleArticle: sample,
      });
      if (!validation.valid) {
        throw new ConnectorNativeValidationError("MAPPING_VALIDATION_FAILED", validation.errors.join(" "), 422, { validation });
      }

      const row = { ...(validation.dryRunRecord || {}) };
      const pkCol = pickPrimaryKeyColumn(model);
      const slugCol = findMappedTarget(mapping.fields, "slug");
      let finalSlug = sanitizeSlug(input.slug || input.title);
      if (slugCol && row[slugCol]) {
        const baseSlug = sanitizeSlug(String(row[slugCol]));
        let cand = baseSlug;
        for (let suffix = 2; suffix <= 15; suffix += 1) {
          const [hit] = await params.pool.query(
            `SELECT 1 FROM ${quoteMysqlTable(model.tableName)} WHERE ${quoteMysqlTable(slugCol)} = ? LIMIT 1`,
            [cand]
          );
          if (hit.length === 0) break;
          cand = `${baseSlug}-${suffix}`;
        }
        finalSlug = cand;
        row[slugCol] = finalSlug;
      }

      const cols = Object.keys(row);
      const vals = cols.map((c) => {
        const v = row[c];
        if (typeof v === "boolean") return v ? 1 : 0;
        if (v !== null && typeof v === "object") return JSON.stringify(v);
        return v;
      });
      const [insRes] = (await params.pool.query(
        `INSERT INTO ${quoteMysqlTable(model.tableName)} (${cols.map(quoteMysqlTable).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        vals
      )) as unknown as [{ insertId?: number | string }, unknown];
      const nativeId = String(row[pkCol] ?? insRes?.insertId ?? crypto.randomUUID());

      await params.pool.query(
        `INSERT INTO ${quoteMysqlTable(linksTable)} (external_article_id, target_table, native_record_id, slug, mapping_version_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE target_table = VALUES(target_table), native_record_id = VALUES(native_record_id), slug = VALUES(slug), updated_at = NOW()`,
        [input.externalArticleId, model.tableName, nativeId, finalSlug, validation.schemaVersionHash]
      );
      activeMapping = mapping;
      return buildReverseRowReader({
        row: { ...row, [pkCol]: nativeId },
        nativeId,
        externalArticleId: input.externalArticleId,
        mapping,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
      await ensureLinksTable();
      const [links] = await params.pool.query(
        `SELECT target_table, native_record_id FROM ${quoteMysqlTable(linksTable)} WHERE external_article_id = ? LIMIT 1`,
        [externalArticleId]
      );
      const link = links[0] as { target_table?: string; native_record_id?: string } | undefined;
      if (!link?.target_table || !link.native_record_id) return null;
      const models = await introspectMysqlModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const pkCol = pickPrimaryKeyColumn(model);
      const [rows] = await params.pool.query(
        `SELECT * FROM ${quoteMysqlTable(model.tableName)} WHERE ${quoteMysqlTable(pkCol)} = ? LIMIT 1`,
        [link.native_record_id]
      );
      if (!rows[0]) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, models).fields,
      };
      return buildReverseRowReader({
        row: rows[0],
        nativeId: link.native_record_id,
        externalArticleId,
        mapping: mapCfg,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async getArticleStatus(externalArticleId: string) {
      return this.findArticleByExternalId(externalArticleId);
    },

    async updateArticle(
      externalArticleId: string,
      patch: ConnectorArticlePatchInput
    ): Promise<ConnectorArticleRecord | null> {
      await ensureLinksTable();
      const [links] = await params.pool.query(
        `SELECT target_table, native_record_id FROM ${quoteMysqlTable(linksTable)} WHERE external_article_id = ? LIMIT 1`,
        [externalArticleId]
      );
      const link = links[0] as { target_table?: string; native_record_id?: string } | undefined;
      if (!link?.target_table || !link.native_record_id) return null;
      const discovered = await discoverSchema();
      const model = discovered.candidateModels.find((m) => m.tableName === link.target_table);
      if (!model) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, discovered.candidateModels).fields,
      };
      const pkCol = pickPrimaryKeyColumn(model);
      const fieldMap = new Map(model.fields.map((f) => [f.name, f]));
      const patchMap: Record<string, unknown> = {};
      const assign = (canon: string, val: unknown) => {
        if (val === undefined) return;
        const col = findMappedTarget(mapCfg.fields, canon);
        if (col && fieldMap.has(col)) patchMap[col] = val;
      };
      assign("title", patch.title);
      assign("slug", patch.slug ? sanitizeSlug(patch.slug) : undefined);
      assign("excerpt", patch.excerpt);
      assign("contentHtml", patch.sanitizedHtml || patch.contentHtml);
      assign("contentMarkdown", patch.contentMarkdown);
      assign("seoTitle", patch.seoTitle);
      assign("seoDescription", patch.seoDescription);
      assign("featuredImageUrl", patch.storedFeaturedImageUrl ?? patch.featuredImage?.url);
      if (patch.status) assign("status", patch.status);

      const cols = Object.keys(patchMap);
      if (cols.length > 0) {
        await params.pool.query(
          `UPDATE ${quoteMysqlTable(model.tableName)} SET ${cols.map((c) => `${quoteMysqlTable(c)} = ?`).join(", ")} WHERE ${quoteMysqlTable(pkCol)} = ?`,
          [...cols.map((c) => patchMap[c]), link.native_record_id]
        );
      }
      return this.findArticleByExternalId(externalArticleId);
    },

    async deleteArticle(externalArticleId: string): Promise<boolean> {
      await ensureLinksTable();
      const [links] = await params.pool.query(
        `SELECT target_table, native_record_id FROM ${quoteMysqlTable(linksTable)} WHERE external_article_id = ? LIMIT 1`,
        [externalArticleId]
      );
      const link = links[0] as { target_table?: string; native_record_id?: string } | undefined;
      if (!link?.target_table || !link.native_record_id) return false;
      const models = await introspectMysqlModels();
      const model = models.find((m) => m.tableName === link.target_table);
      if (model) {
        const pkCol = pickPrimaryKeyColumn(model);
        await params.pool.query(
          `DELETE FROM ${quoteMysqlTable(model.tableName)} WHERE ${quoteMysqlTable(pkCol)} = ?`,
          [link.native_record_id]
        );
      }
      await params.pool.query(`DELETE FROM ${quoteMysqlTable(linksTable)} WHERE external_article_id = ?`, [externalArticleId]);
      return true;
    },
  };
}

// ============================================================================
// 4. MONGODB NATIVE BLOG ADAPTER (collection sampling + $jsonSchema introspection)
// ============================================================================

export interface MongoCollectionLike {
  collectionName?: string;
  find(filter: Record<string, unknown>, opts?: Record<string, unknown>): {
    limit?(n: number): { toArray(): Promise<Array<Record<string, unknown>>> };
    toArray?(): Promise<Array<Record<string, unknown>>>;
  };
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  insertOne(doc: Record<string, unknown>): Promise<{ insertedId: unknown }>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, opts?: Record<string, unknown>): Promise<unknown>;
  deleteOne(filter: Record<string, unknown>): Promise<{ deletedCount?: number }>;
}

export interface MongoDbLike {
  listCollections(): {
    toArray(): Promise<Array<{ name: string; options?: { validator?: { $jsonSchema?: Record<string, unknown> } } }>>;
  };
  collection(name: string): MongoCollectionLike;
}

function inferMongoValueType(v: unknown): string {
  if (Array.isArray(v)) return "array";
  if (v instanceof Date) return "datetime";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "float";
  if (v && typeof v === "object") return "json";
  return "string";
}

function setNestedField(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]!;
    if (!cur[key] || typeof cur[key] !== "object" || Array.isArray(cur[key])) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function getNestedField(obj: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function createMongoNativeBlogAdapter(params: {
  db: MongoDbLike;
  siteUrl: string;
  blogBasePath?: string;
  blogUrlStructure?: string;
  ormAdapter?: string;
  linksCollection?: string;
  defaultMapping?: ActiveMappingConfig | null;
  storeFeaturedImage?: (input: ConnectorStoredImageInput) => Promise<ConnectorStoredImageResult>;
  cacheRevalidator?: (req: { paths: string[]; tags: string[]; slug?: string }) => Promise<{ paths: string[]; tags: string[] }>;
}): NativeSchemaCapableAdapter {
  const linksCol = params.linksCollection || "gwa_native_article_links";
  const blogBasePath = `/${(params.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
  let activeMapping: ActiveMappingConfig | null = params.defaultMapping || null;

  async function introspectMongoModels(): Promise<GwaSchemaModel[]> {
    const collections = await params.db.listCollections().toArray();
    const models: GwaSchemaModel[] = [];

    for (const c of collections) {
      if (c.name.startsWith("system.")) continue;
      const coll = params.db.collection(c.name);
      const cursor = coll.find({});
      const docs = cursor.limit
        ? await cursor.limit(10).toArray()
        : cursor.toArray
          ? await cursor.toArray()
          : [];

      const jsonSchema = c.options?.validator?.$jsonSchema as
        | { required?: string[]; properties?: Record<string, { bsonType?: string | string[] }> }
        | undefined;
      const requiredSet = new Set(jsonSchema?.required || []);
      const fieldMap = new Map<string, GwaSchemaField>();

      fieldMap.set("_id", {
        name: "_id",
        dbColumn: "_id",
        dataType: "uuid",
        nullable: false,
        hasDefault: true,
        isPrimaryKey: true,
        isUnique: true,
      });

      if (jsonSchema?.properties) {
        for (const [k, prop] of Object.entries(jsonSchema.properties)) {
          const rawBson = Array.isArray(prop.bsonType) ? prop.bsonType[0] || "string" : prop.bsonType || "string";
          fieldMap.set(k, {
            name: k,
            dbColumn: k,
            dataType: mapSqlTypeToCanonical(rawBson),
            rawType: rawBson,
            nullable: !requiredSet.has(k),
            hasDefault: false,
          });
        }
      }

      for (const d of docs) {
        for (const [k, val] of Object.entries(d)) {
          if (k === "_id") continue;
          if (!fieldMap.has(k)) {
            fieldMap.set(k, {
              name: k,
              dbColumn: k,
              dataType: inferMongoValueType(val),
              rawType: inferMongoValueType(val),
              nullable: !requiredSet.has(k),
              hasDefault: false,
            });
          }
          if (val && typeof val === "object" && !Array.isArray(val) && !(val instanceof Date)) {
            for (const [subK, subVal] of Object.entries(val as Record<string, unknown>)) {
              const dot = `${k}.${subK}`;
              if (!fieldMap.has(dot)) {
                fieldMap.set(dot, {
                  name: dot,
                  dbColumn: dot,
                  dataType: inferMongoValueType(subVal),
                  rawType: inferMongoValueType(subVal),
                  nullable: true,
                  hasDefault: false,
                });
              }
            }
          }
        }
      }

      models.push({
        name: c.name,
        tableName: c.name,
        ormModelName: c.name,
        confidenceScore: 0,
        matchedSignals: docs.length > 0 ? ["sampled_documents"] : [],
        fields: Array.from(fieldMap.values()),
        relationships: [],
      });
    }

    return scoreAndRankBlogModels(models);
  }

  async function discoverSchema(): Promise<GwaSchemaDiscoveryResponse> {
    const ranked = await introspectMongoModels();
    const top = ranked.find((m) => m.confidenceScore >= 25) || ranked[0] || null;
    const suggestion = top ? suggestFieldMapping(top, ranked) : null;
    return {
      ok: true,
      storageMode: "native",
      databaseType: "mongodb",
      ormAdapter: params.ormAdapter || "mongodb_driver",
      schemaVersionHash: computeSchemaVersionHash(ranked),
      candidateModels: ranked,
      recommendedModel: top ? top.tableName : null,
      suggestedMapping: suggestion
        ? {
            mappingMode: "auto",
            targetModel: suggestion.targetModel,
            targetTable: suggestion.targetTable,
            schemaVersionHash: suggestion.schemaVersionHash,
            confidenceScore: suggestion.confidenceScore,
            fields: suggestion.fields,
            statusTranslations: suggestion.statusTranslations,
            defaultValues: suggestion.defaultValues,
            relationshipMapping: suggestion.relationshipMapping,
          }
        : null,
      suggestedRelationships: suggestion?.relationshipMapping,
      suggestedStatusTranslations: suggestion?.statusTranslations,
      discoveredAt: new Date().toISOString(),
    };
  }

  async function validateMapping(req: GwaMappingValidationRequest): Promise<GwaMappingValidationResponse> {
    const models = await introspectMongoModels();
    const target = models.find((m) => m.tableName === req.targetModel || m.name === req.targetModel);
    if (!target) {
      return {
        ok: false,
        valid: false,
        targetModel: req.targetModel,
        schemaVersionHash: computeSchemaVersionHash(models),
        driftDetected: true,
        requiredMissing: [],
        typeMismatches: [],
        fkIssues: [],
        errors: [`Collection "${req.targetModel}" does not exist in MongoDB database.`],
        warnings: [],
      };
    }
    return buildAndValidateNativePayload({
      model: target,
      allModels: models,
      mapping: req.mapping || (req as { fields?: typeof req.mapping }).fields || {},
      relationshipMapping: req.relationshipMapping,
      statusTranslations: req.statusTranslations,
      defaultValues: req.defaultValues,
      expectedSchemaHash: req.schemaVersionHash,
      sampleArticle: req.sampleArticle,
    });
  }

  return {
    storageMode: "native",
    databaseType: "mongodb",
    ormAdapter: params.ormAdapter || "mongodb_driver",
    discoverSchema,
    validateMapping,
    previewMapping: validateMapping,
    setActiveMapping(m) {
      activeMapping = m;
    },
    getActiveMapping() {
      return activeMapping;
    },
    async healthCheck() {
      await params.db.listCollections().toArray();
      return true;
    },
    ...(params.storeFeaturedImage ? { storeFeaturedImage: params.storeFeaturedImage } : {}),
    ...(params.cacheRevalidator
      ? {
          async revalidateCache(req) {
            const r = await params.cacheRevalidator!(req);
            return {
              ok: true,
              revalidatedPaths: r.paths,
              revalidatedTags: r.tags,
            };
          },
        }
      : {}),
    async createArticle(input: ConnectorArticleCreateInput): Promise<ConnectorArticleRecord> {
      const existing = await this.findArticleByExternalId(input.externalArticleId);
      if (existing) return existing;
      const discovered = await discoverSchema();
      const mapping = normalizeMappingArg(input, activeMapping, discovered);
      const model = discovered.candidateModels.find((m) => m.tableName === mapping.targetTable);
      if (!model) {
        throw new ConnectorNativeValidationError("TARGET_MODEL_NOT_FOUND", `Collection "${mapping.targetTable}" not found.`, 409);
      }

      const sample = extractArticleSample(input);
      const validation = buildAndValidateNativePayload({
        model,
        allModels: discovered.candidateModels,
        mapping: mapping.fields,
        relationshipMapping: mapping.relationshipMapping,
        statusTranslations: mapping.statusTranslations,
        defaultValues: mapping.defaultValues,
        expectedSchemaHash: mapping.schemaVersionHash,
        sampleArticle: sample,
      });
      if (!validation.valid) {
        throw new ConnectorNativeValidationError("MAPPING_VALIDATION_FAILED", validation.errors.join(" "), 422, { validation });
      }

      const doc: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(validation.dryRunRecord || {})) {
        setNestedField(doc, k, v);
      }

      const coll = params.db.collection(model.tableName);
      const slugCol = findMappedTarget(mapping.fields, "slug") || "slug";
      const baseSlug = sanitizeSlug(input.slug || input.title);
      let finalSlug = baseSlug;
      for (let suffix = 2; suffix <= 15; suffix += 1) {
        const hit = await coll.findOne({ [slugCol]: finalSlug });
        if (!hit) break;
        finalSlug = `${baseSlug}-${suffix}`;
      }
      setNestedField(doc, slugCol, finalSlug);

      const ins = await coll.insertOne(doc);
      const nativeId = String(ins.insertedId || doc._id || crypto.randomUUID());

      await params.db.collection(linksCol).updateOne(
        { externalArticleId: input.externalArticleId },
        {
          $set: {
            externalArticleId: input.externalArticleId,
            targetTable: model.tableName,
            nativeRecordId: nativeId,
            slug: finalSlug,
            mappingVersionHash: validation.schemaVersionHash,
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true }
      );

      activeMapping = mapping;
      return buildReverseRowReader({
        row: { ...doc, _id: nativeId },
        nativeId,
        externalArticleId: input.externalArticleId,
        mapping,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async findArticleByExternalId(externalArticleId: string): Promise<ConnectorArticleRecord | null> {
      const link = await params.db.collection(linksCol).findOne({ externalArticleId });
      if (!link?.targetTable || !link.nativeRecordId) return null;
      const models = await introspectMongoModels();
      const model = models.find((m) => m.tableName === String(link.targetTable));
      if (!model) return null;
      const doc = await params.db.collection(model.tableName).findOne({
        $or: [{ _id: link.nativeRecordId }, { slug: link.slug }],
      });
      if (!doc) return null;
      const mapCfg = activeMapping || {
        targetModel: model.name,
        targetTable: model.tableName,
        fields: suggestFieldMapping(model, models).fields,
      };
      // Flatten dot keys into reader view cleanly
      const flatRow: Record<string, unknown> = { ...doc };
      for (const entry of Object.values(mapCfg.fields)) {
        const key = typeof entry === "string" ? entry : entry.targetField;
        if (key.includes(".")) flatRow[key] = getNestedField(doc, key);
      }
      return buildReverseRowReader({
        row: flatRow,
        nativeId: String(link.nativeRecordId),
        externalArticleId,
        mapping: mapCfg,
        siteUrl: params.siteUrl,
        blogBasePath,
        blogUrlStructure: params.blogUrlStructure,
      });
    },

    async getArticleStatus(externalArticleId: string) {
      return this.findArticleByExternalId(externalArticleId);
    },

    async updateArticle(
      externalArticleId: string,
      patch: ConnectorArticlePatchInput
    ): Promise<ConnectorArticleRecord | null> {
      const link = await params.db.collection(linksCol).findOne({ externalArticleId });
      if (!link?.targetTable || !link.nativeRecordId) return null;
      const mapCfg = activeMapping;
      if (!mapCfg) return null;
      const setObj: Record<string, unknown> = {};
      const assign = (canon: string, val: unknown) => {
        if (val === undefined) return;
        const f = findMappedTarget(mapCfg.fields, canon);
        if (f) setObj[f] = val;
      };
      assign("title", patch.title);
      assign("slug", patch.slug ? sanitizeSlug(patch.slug) : undefined);
      assign("excerpt", patch.excerpt);
      assign("contentHtml", patch.sanitizedHtml || patch.contentHtml);
      assign("contentMarkdown", patch.contentMarkdown);
      assign("seoTitle", patch.seoTitle);
      assign("seoDescription", patch.seoDescription);
      assign("featuredImageUrl", patch.storedFeaturedImageUrl ?? patch.featuredImage?.url);
      if (patch.status) assign("status", patch.status);
      if (Object.keys(setObj).length > 0) {
        await params.db.collection(String(link.targetTable)).updateOne(
          { $or: [{ _id: link.nativeRecordId }, { slug: link.slug }] },
          { $set: setObj }
        );
      }
      return this.findArticleByExternalId(externalArticleId);
    },

    async deleteArticle(externalArticleId: string): Promise<boolean> {
      const link = await params.db.collection(linksCol).findOne({ externalArticleId });
      if (!link?.targetTable || !link.nativeRecordId) return false;
      await params.db.collection(String(link.targetTable)).deleteOne({
        $or: [{ _id: link.nativeRecordId }, { slug: link.slug }],
      });
      await params.db.collection(linksCol).deleteOne({ externalArticleId });
      return true;
    },
  };
}
