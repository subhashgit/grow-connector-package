import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  NodeSqliteConnectorStore,
  createNextAppRouterHandler,
  loadConnectorCredentialsFromEnv,
} from "@growaimaster/website-connector";

function escapeHtml(input) {
  return String(input || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderNextArticleHtml(article) {
  const canonical = article.canonicalUrl || article.publishedUrl || "";
  const imgTag = article.featuredImageUrl
    ? `<img src="${escapeHtml(article.featuredImageUrl)}" alt="${escapeHtml(
        article.featuredImageAltText || article.title
      )}" />`
    : "";
  return `<!DOCTYPE html>
<html lang="${escapeHtml(article.language || "en")}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(article.seoTitle || article.title)} | Next.js Staging</title>
  <meta name="description" content="${escapeHtml(article.seoDescription || article.excerpt || "")}" />
  ${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}" />` : ""}
</head>
<body>
  <main>
    <article data-framework="nextjs" data-external-id="${escapeHtml(article.externalArticleId)}">
      <h1>${escapeHtml(article.title)}</h1>
      <p>${escapeHtml(article.excerpt || "")}</p>
      ${imgTag}
      <div class="gwa-content">${article.contentHtml || ""}</div>
    </article>
  </main>
</body>
</html>`;
}

const port = Number(process.env.PORT || 4101);
const siteUrl = (process.env.SITE_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
const dbPath = process.env.DB_PATH || path.join(process.cwd(), ".data/nextjs-blog.sqlite");
const mediaDir = process.env.MEDIA_DIR || path.join(process.cwd(), ".data/uploads");
const credentials = loadConnectorCredentialsFromEnv(process.env);

const store = new NodeSqliteConnectorStore({
  dbPath,
  siteUrl,
  blogBasePath: "/blog",
  mediaOutputDir: mediaDir,
  mediaPublicPrefix: "/uploads/gwa",
});

// Exact same Web-Standard Next.js App Router handler used in app/api/growaimaster/v1/[[...slug]]/route.ts
const nextHandlers = createNextAppRouterHandler({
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

const server = http.createServer(async (req, res) => {
  const urlStr = req.url || "/";
  const parsed = new URL(urlStr, `http://127.0.0.1:${port}`);
  const pathname = parsed.pathname;

  if (pathname.startsWith("/api/growaimaster/v1") || pathname.startsWith("/api/growwithai/v1")) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBuf = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    const proto = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : "http";
    const fullReqUrl = `${proto}://${req.headers.host || `127.0.0.1:${port}`}${urlStr}`;
    const webReq = new Request(fullReqUrl, {
      method: req.method || "GET",
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBuf,
    });
    const handlerFn = nextHandlers[req.method] || nextHandlers.GET;
    const webRes = await handlerFn(webReq);
    const resHeaders = {};
    webRes.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });
    res.writeHead(webRes.status, resHeaders);
    res.end(await webRes.text());
    return;
  }

  if (pathname.startsWith("/uploads/gwa/")) {
    const safeFile = path.basename(pathname);
    const target = path.join(mediaDir, safeFile);
    if (fs.existsSync(target)) {
      const ext = path.extname(safeFile).toLowerCase();
      const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      res.writeHead(200, { "Content-Type": mime });
      fs.createReadStream(target).pipe(res);
      return;
    }
  }

  if (pathname === "/blog") {
    const articles = store.listPublicArticles();
    const listHtml = articles
      .map((a) => `<li><a href="/blog/${encodeURIComponent(a.slug)}">${escapeHtml(a.title)}</a></li>`)
      .join("");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html><html><body><h1>Next.js Staging Blog</h1><ul>${listHtml}</ul></body></html>`);
    return;
  }

  if (pathname.startsWith("/blog/") && !pathname.startsWith("/blog/preview/")) {
    const slug = decodeURIComponent(pathname.slice("/blog/".length));
    const article = store.getPublicArticleBySlug(slug);
    if (!article) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>Not Found</h1>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderNextArticleHtml(article));
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("GrowAImaster Next.js Example Ready");
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`GWA_EXAMPLE_READY port=${server.address().port}\n`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
