import type { ConnectorConfig } from "@growwithai/website-connector-core";
import { createConnectorRouter } from "@growwithai/website-connector-core";

export interface NextLikeRequest {
  method: string;
  url: string;
  headers: {
    forEach(cb: (value: string, key: string) => void): void;
  };
  text(): Promise<string>;
}

/**
 * Creates Web Standard `GET` / `POST` / `PATCH` Route Handlers for Next.js App Router:
 *   `app/api/growwithai/v1/[[...slug]]/route.ts` (or `app/api/growwithai/v1/route.ts`)
 */
export function createNextAppRouterHandler(config: ConnectorConfig) {
  const router = createConnectorRouter({
    ...config,
    framework: config.framework || "nextjs",
  });

  async function handler(req: NextLikeRequest): Promise<Response> {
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

    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: result.headers,
    });
  }

  return {
    GET: handler,
    POST: handler,
    PATCH: handler,
  };
}
