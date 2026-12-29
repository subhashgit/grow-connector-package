import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConnectorConfig } from "@growaimaster/website-connector-core";
import { createConnectorRouter } from "@growaimaster/website-connector-core";

export * from "@growaimaster/website-connector-core";
export * from "./next.js";
export * from "./express.js";
export * from "./nestjs.js";

/**
 * Pure Node `http.createServer` request listener for custom Node backends without Express/Next.js.
 */
export function createNodeHttpHandler(config: ConnectorConfig) {
  const router = createConnectorRouter({
    ...config,
    framework: config.framework || "nodejs",
  });

  return async function handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const path = req.url || "/";
    const chunks: Buffer[] = [];
    if (method !== "GET" && method !== "HEAD") {
      await new Promise<void>((resolve, reject) => {
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => resolve());
        req.on("error", reject);
      });
    }
    const rawBody = Buffer.concat(chunks);
    const result = await router.handle({
      method,
      path,
      headers: req.headers,
      rawBody,
      protocol:
        typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"]
          : "http",
    });
    res.writeHead(result.status, result.headers);
    res.end(JSON.stringify(result.body));
  };
}

/**
 * Convenience env loader reading standard `GROWAIMASTER_*` variables with backward-compatible
 * fallback to legacy `GROWWITHAI_*` variables on the customer server.
 */
export function loadConnectorCredentialsFromEnv(env: Record<string, string | undefined> = process.env) {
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
