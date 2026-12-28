import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConnectorConfig } from "@growwithai/website-connector-core";
import { createConnectorRouter } from "@growwithai/website-connector-core";

export * from "@growwithai/website-connector-core";
export * from "./next.js";
export * from "./express.js";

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

/** Convenience env loader reading standard `GROWWITHAI_*` variables on the customer server. */
export function loadConnectorCredentialsFromEnv(env: Record<string, string | undefined> = process.env) {
  return {
    siteId: (env.GROWWITHAI_SITE_ID || "").trim(),
    keyId: (env.GROWWITHAI_KEY_ID || "").trim(),
    signingSecret: (env.GROWWITHAI_SIGNING_SECRET || "").trim(),
    secondaryKeyId: (env.GROWWITHAI_SECONDARY_KEY_ID || "").trim() || null,
    secondarySigningSecret: (env.GROWWITHAI_SECONDARY_SIGNING_SECRET || "").trim() || null,
    secondaryExpiresAt: (env.GROWWITHAI_SECONDARY_EXPIRES_AT || "").trim() || null,
    bearerToken: (env.GROWWITHAI_API_KEY || "").trim() || null,
  };
}
