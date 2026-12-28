import path from "node:path";
import {
  NodeSqliteConnectorStore,
  createNextAppRouterHandler,
  loadConnectorCredentialsFromEnv,
} from "@growwithai/website-connector";

const globalForConnector = globalThis;

export function getConnectorStore() {
  if (!globalForConnector.__gwaNextStore) {
    const port = Number(process.env.PORT || 4101);
    const siteUrl = (process.env.SITE_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
    globalForConnector.__gwaNextStore = new NodeSqliteConnectorStore({
      dbPath: process.env.DB_PATH || path.join(process.cwd(), ".data/nextjs-blog.sqlite"),
      siteUrl,
      blogBasePath: "/blog",
      mediaOutputDir: process.env.MEDIA_DIR || path.join(process.cwd(), ".data/uploads"),
      mediaPublicPrefix: "/uploads/gwa",
    });
  }
  return globalForConnector.__gwaNextStore;
}

export function getNextHandlers() {
  const store = getConnectorStore();
  const credentials = loadConnectorCredentialsFromEnv(process.env);
  const port = Number(process.env.PORT || 4101);
  const siteUrl = (process.env.SITE_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
  return createNextAppRouterHandler({
    credentials,
    adapter: store,
    nonceStore: store,
    idempotencyStore: store,
    operationStore: store,
    framework: "nextjs",
    siteUrl,
    blogBasePath: "/blog",
    requireHttps: process.env.GWA_REQUIRE_HTTPS !== "false",
    allowEphemeralNonceStore: false,
    skipMediaFetchSsrfInTests: process.env.GWA_ALLOW_LOCAL_MEDIA_FETCH === "true",
  });
}
