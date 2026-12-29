import type { ConnectorConfig } from "@growaimaster/website-connector-core";
import { createConnectorRouter } from "@growaimaster/website-connector-core";

export interface NestLikeRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  protocol?: string;
  rawBody?: Buffer | string;
  body?: unknown;
  on?: (event: string, listener: (chunk: Buffer | Error) => void) => void;
  readableEnded?: boolean;
}

export interface NestLikeResponse {
  status?(code: number): NestLikeResponse;
  code?(code: number): NestLikeResponse;
  setHeader?(name: string, value: string): void;
  header?(name: string, value: string): void;
  json?(body: unknown): void;
  send?(body: unknown): void;
}

function readNestBody(req: NestLikeRequest): Promise<Buffer> {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (typeof req.rawBody === "string") return Promise.resolve(Buffer.from(req.rawBody, "utf8"));
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === "string") return Promise.resolve(Buffer.from(req.body, "utf8"));
  if (req.body && typeof req.body === "object" && req.readableEnded !== false) {
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), "utf8"));
  }
  if (!req.on) return Promise.resolve(Buffer.alloc(0));
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on!("data", (chunk: Buffer | Error) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    });
    req.on!("end", () => resolve(Buffer.concat(chunks)));
    req.on!("error", (err: Buffer | Error) => reject(err));
  });
}

/**
 * Creates a NestJS-compatible HTTP middleware / controller delegate supporting both Express and Fastify adapters.
 * Register in `AppModule.configure(consumer)` for `api/growaimaster/v1/*` (and legacy `api/growwithai/v1/*`) with `NestFactory.create(AppModule, { rawBody: true })`.
 */
export function createNestJsMiddleware(config: ConnectorConfig) {
  const router = createConnectorRouter({
    ...config,
    framework: config.framework || "nestjs",
  });

  return async function growAImasterNestMiddleware(
    req: NestLikeRequest,
    res: NestLikeResponse,
    _next?: (err?: unknown) => void
  ): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const fullPath = req.originalUrl || req.url || "/";
    const rawBody = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readNestBody(req);

    const result = await router.handle({
      method,
      path: fullPath,
      headers: req.headers,
      rawBody,
      protocol: req.protocol,
    });

    for (const [k, v] of Object.entries(result.headers)) {
      if (res.setHeader) res.setHeader(k, v);
      else if (res.header) res.header(k, v);
    }
    if (res.status) res.status(result.status);
    else if (res.code) res.code(result.status);

    if (res.json) res.json(result.body);
    else if (res.send) res.send(result.body);
  };
}

/** Convenience controller delegate for NestJS `@All(['api/growaimaster/v1/*', 'api/growwithai/v1/*'])` routes. */
export function createNestConnectorHandler(config: ConnectorConfig) {
  return createNestJsMiddleware(config);
}
