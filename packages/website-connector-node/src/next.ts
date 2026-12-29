import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConnectorArticleRecord,
  ConnectorConfig,
  ConnectorDatabaseAdapter,
  IdempotencyStore,
  NonceStore,
  OperationStore,
} from "@growaimaster/website-connector-core";
import {
  GWA_CONNECTOR_NAME,
  GWA_CURRENT_SDK_VERSION,
  GWA_PROTOCOL_VERSION,
  JsonFileConnectorStore,
  NodeSqliteConnectorStore,
  createConnectorRouter,
  isNodeSqliteAvailable,
} from "@growaimaster/website-connector-core";

export interface NextLikeRequest {
  method: string;
  url: string;
  headers: {
    forEach(cb: (value: string, key: string) => void): void;
    get?(name: string): string | null;
  };
  text(): Promise<string>;
}

export type DefaultNextConnectorStore = (NodeSqliteConnectorStore | JsonFileConnectorStore) & {
  listPublicArticles(): ConnectorArticleRecord[];
  getPublicArticleBySlug(slug: string): ConnectorArticleRecord | null;
};

type NextConfigOverride = ConnectorConfig | (() => ConnectorConfig | Promise<ConnectorConfig>);

const globalForGwaNext = globalThis as unknown as {
  __gwaNextCustomConfig?: NextConfigOverride;
  __gwaNextDefaultStores?: Map<string, DefaultNextConnectorStore>;
};

function readCredentialsFromEnv(env: Record<string, string | undefined> = process.env) {
  const revokedRaw = (env.GROWAIMASTER_REVOKED_KEY_IDS || env.GROWWITHAI_REVOKED_KEY_IDS || "").trim();
  const revokedKeyIds = revokedRaw
    ? revokedRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  return {
    siteId: (env.GROWAIMASTER_SITE_ID || env.GROWWITHAI_SITE_ID || "").trim(),
    keyId: (env.GROWAIMASTER_KEY_ID || env.GROWWITHAI_KEY_ID || "").trim(),
    signingSecret: (env.GROWAIMASTER_SIGNING_SECRET || env.GROWWITHAI_SIGNING_SECRET || "").trim(),
    secondaryKeyId: (env.GROWAIMASTER_SECONDARY_KEY_ID || env.GROWWITHAI_SECONDARY_KEY_ID || "").trim() || null,
    secondarySigningSecret:
      (env.GROWAIMASTER_SECONDARY_SIGNING_SECRET || env.GROWWITHAI_SECONDARY_SIGNING_SECRET || "").trim() || null,
    secondaryExpiresAt: (env.GROWAIMASTER_SECONDARY_EXPIRES_AT || env.GROWWITHAI_SECONDARY_EXPIRES_AT || "").trim() || null,
    bearerToken: (env.GROWAIMASTER_API_KEY || env.GROWWITHAI_API_KEY || "").trim() || null,
    ...(revokedKeyIds?.length ? { revokedKeyIds } : {}),
  };
}

function resolveRequestOrigin(req: Request | NextLikeRequest): string {
  const parsedUrl = new URL(req.url);
  const envSite = (process.env.SITE_URL || process.env.NEXT_PUBLIC_SITE_URL || "").trim();
  if (envSite) {
    return envSite.replace(/\/$/, "");
  }
  let forwardedHost = "";
  let forwardedProto = "";
  req.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower === "x-forwarded-host" && !forwardedHost) forwardedHost = v.split(",")[0].trim();
    if (lower === "x-forwarded-proto" && !forwardedProto) forwardedProto = v.split(",")[0].trim();
  });
  const proto = (forwardedProto || parsedUrl.protocol.replace(":", "") || "https").toLowerCase();
  const host = forwardedHost || parsedUrl.host;
  return `${proto}://${host}`.replace(/\/$/, "");
}

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().split(":")[0].replace(/^\[|\]$/g, "");
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

function resolveDefaultDataDir(): { dir: string; writable: boolean; mediaDir: string } {
  const explicitDbPath = (
    process.env.GROWAIMASTER_SQLITE_PATH ||
    process.env.GROWWITHAI_SQLITE_PATH ||
    process.env.GWA_SQLITE_PATH ||
    ""
  ).trim();
  const explicitMediaDir = (process.env.GROWAIMASTER_MEDIA_DIR || process.env.GROWWITHAI_MEDIA_DIR || "").trim();
  const primaryDir = path.resolve(process.cwd(), ".data", "growaimaster");
  const legacyDir = path.resolve(process.cwd(), ".data", "growwithai");
  const targetDir = explicitDbPath
    ? path.dirname(path.resolve(explicitDbPath))
    : !fs.existsSync(primaryDir) && fs.existsSync(legacyDir)
      ? legacyDir
      : primaryDir;
  const mediaDir = explicitMediaDir ? path.resolve(explicitMediaDir) : path.join(targetDir, "media");

  const probeDir = (candidate: string): boolean => {
    try {
      fs.mkdirSync(candidate, { recursive: true });
      const probeFile = path.join(candidate, `.gwa-write-probe-${process.pid}`);
      fs.writeFileSync(probeFile, "ok", "utf8");
      fs.unlinkSync(probeFile);
      return true;
    } catch {
      return false;
    }
  };

  if (probeDir(targetDir)) {
    probeDir(mediaDir);
    return { dir: targetDir, writable: true, mediaDir };
  }

  if (process.env.GROWAIMASTER_ALLOW_EPHEMERAL_FALLBACK === "true" || process.env.GWA_ALLOW_EPHEMERAL_FALLBACK === "true") {
    const tmpDir = path.join(os.tmpdir(), "growaimaster-connector");
    const tmpMedia = path.join(tmpDir, "media");
    if (probeDir(tmpDir)) {
      probeDir(tmpMedia);
      return { dir: tmpDir, writable: true, mediaDir: tmpMedia };
    }
  }

  return { dir: targetDir, writable: false, mediaDir };
}

/**
 * Optionally registers a custom ConnectorConfig (e.g. PostgreSQL `createPgPoolConnectorStore`,
 * Prisma `createPrismaConnectorAdapter`, or Drizzle adapter) used by `@growaimaster/website-connector/next`.
 */
export function configureNextConnector(configOrFactory: NextConfigOverride): void {
  globalForGwaNext.__gwaNextCustomConfig = configOrFactory;
}

/**
 * Returns or lazily opens the default persistent Next.js store (Node SQLite on Node 22.5+,
 * atomic JSON file store on Node 18/20). Throws only if the filesystem is read-only without fallback.
 */
export function getDefaultNextConnectorStore(siteUrlOverride?: string): DefaultNextConnectorStore {
  const { dir, writable, mediaDir } = resolveDefaultDataDir();
  if (!writable) {
    throw new Error(
      `Read-only filesystem at "${dir}". Configure a persistent database adapter (PostgreSQL or Prisma via configureNextConnector()) for serverless deployments.`
    );
  }

  const siteUrl = (
    siteUrlOverride ||
    process.env.SITE_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    "http://localhost:3000"
  ).replace(/\/$/, "");
  const blogBasePath =
    (process.env.GROWAIMASTER_BLOG_BASE_PATH || process.env.GROWWITHAI_BLOG_BASE_PATH || "/blog").trim() || "/blog";
  const cacheKey = `${dir}|${siteUrl}|${blogBasePath}`;

  if (!globalForGwaNext.__gwaNextDefaultStores) {
    globalForGwaNext.__gwaNextDefaultStores = new Map();
  }
  const existing = globalForGwaNext.__gwaNextDefaultStores.get(cacheKey);
  if (existing) return existing;

  const explicitDbPath = (
    process.env.GROWAIMASTER_SQLITE_PATH ||
    process.env.GROWWITHAI_SQLITE_PATH ||
    process.env.GWA_SQLITE_PATH ||
    ""
  ).trim();
  let store: DefaultNextConnectorStore;
  if (isNodeSqliteAvailable()) {
    store = new NodeSqliteConnectorStore({
      dbPath: explicitDbPath ? path.resolve(explicitDbPath) : path.join(dir, "connector.sqlite"),
      siteUrl,
      blogBasePath,
      mediaOutputDir: mediaDir,
      mediaPublicPrefix: "/api/growaimaster/v1/media",
    });
  } else {
    store = new JsonFileConnectorStore({
      filePath: explicitDbPath ? path.resolve(explicitDbPath) : path.join(dir, "connector-store.json"),
      siteUrl,
      blogBasePath,
      mediaOutputDir: mediaDir,
      mediaPublicPrefix: "/api/growaimaster/v1/media",
    });
  }

  globalForGwaNext.__gwaNextDefaultStores.set(cacheKey, store);
  return store;
}

/** Convenience blog reader for zero-config Next.js sites (safe during `next build`). */
export function listPublishedArticles(): ConnectorArticleRecord[] {
  try {
    return getDefaultNextConnectorStore().listPublicArticles();
  } catch {
    return [];
  }
}

/** Convenience single-article reader for Next.js `app/blog/[slug]/page.tsx`. */
export function getPublishedArticleBySlug(slug: string): ConnectorArticleRecord | null {
  try {
    return getDefaultNextConnectorStore().getPublicArticleBySlug(slug);
  } catch {
    return null;
  }
}

const routerCache = new WeakMap<ConnectorConfig, ReturnType<typeof createConnectorRouter>>();

async function dispatchNextRequest(config: ConnectorConfig, req: Request | NextLikeRequest): Promise<Response> {
  let router = routerCache.get(config);
  if (!router) {
    const resolvedBlogBase = `/${(config.blogBasePath || "/blog").replace(/^\/+|\/+$/g, "")}`;
    const effectiveCacheRevalidator =
      config.cacheRevalidator ??
      (config.adapter.revalidateCache
        ? undefined
        : createNextCacheRevalidator([resolvedBlogBase, "/sitemap.xml"]));
    router = createConnectorRouter({
      ...config,
      framework: config.framework || "nextjs",
      ...(effectiveCacheRevalidator ? { cacheRevalidator: effectiveCacheRevalidator } : {}),
    });
    routerCache.set(config, router);
  }
  const parsedUrl = new URL(req.url);
  const fullPath = `${parsedUrl.pathname}${parsedUrl.search}`;
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const method = req.method.toUpperCase();
  const rawBody = method === "GET" || method === "HEAD" ? "" : await req.text();

  const result = await router.handle({
    method,
    path: fullPath,
    headers,
    rawBody,
    protocol: parsedUrl.protocol.replace(":", ""),
  });

  if (result.binaryBody) {
    return new Response(new Uint8Array(result.binaryBody), {
      status: result.status,
      headers: result.headers,
    });
  }

  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

/**
 * Creates Web Standard `GET` / `POST` / `PUT` / `PATCH` / `DELETE` Route Handlers for Next.js App Router:
 *   `app/api/growaimaster/v1/[[...slug]]/route.ts` (and legacy `app/api/growwithai/v1/[[...slug]]/route.ts`)
 */
export function createNextAppRouterHandler(config: ConnectorConfig) {
  async function handler(req: Request): Promise<Response> {
    return dispatchNextRequest(config, req);
  }

  return {
    GET: handler,
    POST: handler,
    PUT: handler,
    PATCH: handler,
    DELETE: handler,
  };
}

function unconfiguredJson(status: number, code: string, message: string, dbReady: boolean, authReady: boolean): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      status: dbReady ? "unconfigured" : "error",
      connector: GWA_CONNECTOR_NAME,
      connectorVersion: GWA_CURRENT_SDK_VERSION,
      protocolVersion: GWA_PROTOCOL_VERSION,
      authenticationReady: authReady,
      databaseAdapterReady: dbReady,
      error: { code, message },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-GWA-Protocol-Version": GWA_PROTOCOL_VERSION,
        "X-GWA-SDK-Version": GWA_CURRENT_SDK_VERSION,
      },
    }
  );
}

/**
 * Zero-configuration Next.js App Router route handler.
 * Usage in `app/api/growaimaster/v1/[[...slug]]/route.ts`:
 *   `export { GET, POST, PUT, PATCH, DELETE } from "@growaimaster/website-connector/next";`
 */
async function autoNextAppRouterHandler(req: Request): Promise<Response> {
  if (globalForGwaNext.__gwaNextCustomConfig) {
    const resolved =
      typeof globalForGwaNext.__gwaNextCustomConfig === "function"
        ? await globalForGwaNext.__gwaNextCustomConfig()
        : globalForGwaNext.__gwaNextCustomConfig;
    return dispatchNextRequest(resolved, req);
  }

  const credentials = readCredentialsFromEnv(process.env);
  const hasHmac = Boolean(credentials.siteId && credentials.keyId && credentials.signingSecret);
  const hasBearer = Boolean(credentials.siteId && credentials.bearerToken);

  if (!hasHmac && !hasBearer) {
    return unconfiguredJson(
      503,
      "CREDENTIALS_NOT_CONFIGURED",
      "GrowAImaster Connector route is active, but server environment variables (GROWAIMASTER_SITE_ID, GROWAIMASTER_KEY_ID, GROWAIMASTER_SIGNING_SECRET, or legacy GROWWITHAI_* variables) are not configured.",
      true,
      false
    );
  }

  const origin = resolveRequestOrigin(req);
  const parsedReqUrl = new URL(req.url);
  const hostHeader = (() => {
    let h = parsedReqUrl.host;
    req.headers.forEach((v, k) => {
      if (k.toLowerCase() === "host" && v) h = v;
    });
    return h;
  })();

  let store: DefaultNextConnectorStore;
  const { writable, mediaDir } = resolveDefaultDataDir();
  if (!writable) {
    return unconfiguredJson(
      503,
      "DATABASE_ADAPTER_NOT_CONFIGURED",
      "GrowAImaster Connector credentials are present, but this environment has a read-only filesystem. Configure a PostgreSQL or Prisma adapter via configureNextConnector().",
      false,
      true
    );
  }

  try {
    store = getDefaultNextConnectorStore(origin);
  } catch (err) {
    return unconfiguredJson(
      503,
      "DATABASE_ADAPTER_NOT_CONFIGURED",
      err instanceof Error ? err.message : "Failed to initialize default connector storage.",
      false,
      true
    );
  }

  const requireHttpsEnv = process.env.GROWAIMASTER_REQUIRE_HTTPS || process.env.GWA_REQUIRE_HTTPS;
  const requireHttps =
    requireHttpsEnv === "false"
      ? false
      : process.env.NODE_ENV === "production" && !isLoopbackHost(hostHeader);

  return dispatchNextRequest(
    {
      credentials,
      adapter: store as ConnectorDatabaseAdapter,
      nonceStore: store as NonceStore,
      idempotencyStore: store as IdempotencyStore,
      operationStore: store as OperationStore,
      framework: "nextjs",
      siteUrl: origin,
      blogBasePath: (process.env.GROWAIMASTER_BLOG_BASE_PATH || process.env.GROWWITHAI_BLOG_BASE_PATH || "/blog").trim() || "/blog",
      mediaPublicServeDir: mediaDir,
      requireHttps,
      allowEphemeralNonceStore: false,
      skipMediaFetchSsrfInTests:
        process.env.GROWAIMASTER_ALLOW_LOCAL_MEDIA_FETCH === "true" ||
        process.env.GWA_ALLOW_LOCAL_MEDIA_FETCH === "true",
    },
    req
  );
}

export const GET = autoNextAppRouterHandler;
export const POST = autoNextAppRouterHandler;
export const PUT = autoNextAppRouterHandler;
export const PATCH = autoNextAppRouterHandler;
export const DELETE = autoNextAppRouterHandler;

/**
 * Creates a Next.js App Router cache revalidator using dynamic `next/cache` imports
 * (`revalidatePath`, `revalidateTag`) safe across Next 13/14/15+ and non-Next test runtimes.
 */
export function createNextCacheRevalidator(defaultPaths: string[] = ["/blog", "/sitemap.xml"]) {
  return async function revalidateNextBlogCache(req: {
    paths: string[];
    tags: string[];
    slug?: string;
  }) {
    const nextCacheMod = "next/cache";
    const nextCache = (await import(nextCacheMod).catch(() => null)) as {
      revalidatePath?: (path: string) => void;
      revalidateTag?: (tag: string) => void;
    } | null;
    const revalidatedPaths: string[] = [];
    const revalidatedTags: string[] = [];
    const allPaths = Array.from(
      new Set([
        ...defaultPaths,
        ...(req.paths || []),
        ...(req.slug ? [`/blog/${req.slug}`] : []),
      ])
    );

    if (nextCache && typeof nextCache.revalidatePath === "function") {
      for (const p of allPaths) {
        try {
          nextCache.revalidatePath(p);
          revalidatedPaths.push(p);
        } catch {
          // Non-Next request context (e.g. unit test without async local storage)
        }
      }
    }
    if (nextCache && typeof nextCache.revalidateTag === "function") {
      for (const t of req.tags || []) {
        try {
          nextCache.revalidateTag(t);
          revalidatedTags.push(t);
        } catch {
          // ignore outside Next runtime
        }
      }
    }

    return {
      revalidatedPaths,
      revalidatedTags,
      message:
        revalidatedPaths.length > 0 || revalidatedTags.length > 0
          ? `Revalidated ${revalidatedPaths.length} Next.js path(s) and ${revalidatedTags.length} tag(s).`
          : "Next.js cache revalidator invoked.",
    };
  };
}
