import type { ConnectorConfig } from "@growaimaster/website-connector-core";
import { createConnectorRouter } from "@growaimaster/website-connector-core";

export interface ExpressLikeRequest {
  method: string;
  url: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
  rawBody?: string | Buffer;
  body?: unknown;
  on(event: string, listener: (chunk: Buffer | Error) => void): void;
  destroyed?: boolean;
  readableEnded?: boolean;
}

export interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  set(headers: Record<string, string>): ExpressLikeResponse;
  setHeader(name: string, value: string): void;
  json(body: unknown): void;
}

function readRawStreamBody(req: ExpressLikeRequest): Promise<Buffer> {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (typeof req.rawBody === "string") return Promise.resolve(Buffer.from(req.rawBody, "utf8"));
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === "string") return Promise.resolve(Buffer.from(req.body, "utf8"));
  if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0 && req.readableEnded) {
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), "utf8"));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | Error) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err: Buffer | Error) => reject(err));
  });
}

/**
 * Framework-agnostic Express / Node HTTP middleware handling `/api/growaimaster/v1/*` and legacy `/api/growwithai/v1/*`.
 * Mount on `app.use('/api/growaimaster/v1', createExpressMiddleware(config))` BEFORE global `express.json()`
 * OR after `express.json({ verify: (req, _res, buf) => { req.rawBody = buf } })`.
 */
export function createExpressMiddleware(config: ConnectorConfig) {
  const router = createConnectorRouter({
    ...config,
    framework: config.framework || "express",
  });

  return async function growAImasterExpressHandler(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next?: (err?: unknown) => void
  ): Promise<void> {
    try {
      const fullPath = req.originalUrl || req.url;
      const method = req.method.toUpperCase();
      const rawBody = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRawStreamBody(req);

      const result = await router.handle({
        method,
        path: fullPath,
        headers: req.headers,
        rawBody,
        protocol: req.protocol,
      });

      for (const [k, v] of Object.entries(result.headers)) {
        res.setHeader(k, v);
      }
      res.status(result.status).json(result.body);
    } catch (err) {
      if (next) next(err);
      else {
        res.status(500).json({
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : "Connector middleware error",
          },
        });
      }
    }
  };
}
