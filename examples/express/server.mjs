import fs from "node:fs";
import path from "node:path";
import express from "express";
import {
  NodeSqliteConnectorStore,
  createExpressMiddleware,
  loadConnectorCredentialsFromEnv,
} from "@growaimaster/website-connector";

function escapeHtml(input) {
  return String(input || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderArticleHtml(article, siteName) {
  const canonical = article.canonicalUrl || article.publishedUrl || "";
  const imgTag = article.featuredImageUrl
    ? `<figure><img src="${escapeHtml(article.featuredImageUrl)}" alt="${escapeHtml(
        article.featuredImageAltText || article.title
      )}" style="max-width:100%;height:auto;border-radius:12px;" /></figure>`
    : "";
  const ldJson = article.schemaJsonLd
    ? `<script type="application/ld+json">${JSON.stringify(article.schemaJsonLd)}</script>`
    : "";
  return `<!DOCTYPE html>
<html lang="${escapeHtml(article.language || "en")}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(article.seoTitle || article.title)} | ${escapeHtml(siteName)}</title>
  <meta name="description" content="${escapeHtml(article.seoDescription || article.excerpt || "")}" />
  ${canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}" />` : ""}
  ${ldJson}
</head>
<body>
  <main style="max-width:760px;margin:2rem auto;font-family:system-ui,sans-serif;padding:0 1rem;">
    <article data-external-id="${escapeHtml(article.externalArticleId)}" data-status="${escapeHtml(article.status)}">
      <h1>${escapeHtml(article.title)}</h1>
      <p>${escapeHtml(article.excerpt || "")}</p>
      ${imgTag}
      <div class="gwa-content">${article.contentHtml || ""}</div>
    </article>
  </main>
</body>
</html>`;
}

const port = Number(process.env.PORT || 4102);
const siteUrl = (process.env.SITE_URL || `http://127.0.0.1:${port}`).replace(/\/$/, "");
const dbPath = process.env.DB_PATH || path.join(process.cwd(), ".data/express-blog.sqlite");
const mediaDir = process.env.MEDIA_DIR || path.join(process.cwd(), ".data/uploads");
const credentials = loadConnectorCredentialsFromEnv(process.env);

const store = new NodeSqliteConnectorStore({
  dbPath,
  siteUrl,
  blogBasePath: "/blog",
  mediaOutputDir: mediaDir,
  mediaPublicPrefix: "/uploads/gwa",
});

const app = express();
app.set("trust proxy", true);

// Mount official GrowAImaster Protocol v1 middleware BEFORE body parsers so raw body bytes remain intact.
// Mounts both primary /api/growaimaster/v1 and legacy /api/growwithai/v1 for zero-downtime migration.
app.use(
  ["/api/growaimaster/v1", "/api/growwithai/v1"],
  createExpressMiddleware({
    credentials,
    adapter: store,
    nonceStore: store,
    idempotencyStore: store,
    operationStore: store,
    framework: "express",
    siteUrl,
    blogBasePath: "/blog",
    requireHttps: process.env.GWA_REQUIRE_HTTPS !== "false",
    allowEphemeralNonceStore: false,
    asyncMode: process.env.GWA_ASYNC_MODE === "true",
    skipMediaFetchSsrfInTests: process.env.GWA_ALLOW_LOCAL_MEDIA_FETCH === "true",
  })
);

app.use("/uploads/gwa", express.static(mediaDir));

app.get("/blog", (_req, res) => {
  const articles = store.listPublicArticles();
  const items = articles
    .map(
      (a) =>
        `<li><a href="/blog/${encodeURIComponent(a.slug)}">${escapeHtml(a.title)}</a></li>`
    )
    .join("");
  res.type("html").send(`<!DOCTYPE html><html><body><h1>Express Staging Blog</h1><ul>${items}</ul></body></html>`);
});

app.get("/blog/:slug", (req, res) => {
  const article = store.getPublicArticleBySlug(req.params.slug);
  if (!article) {
    res.status(404).type("html").send("<h1>Article Not Found</h1>");
    return;
  }
  res.type("html").send(renderArticleHtml(article, "Express Staging Blog"));
});

app.get("/blog/preview/:slug", async (req, res) => {
  const list = store.listPublicArticles();
  const found = list.find((a) => a.slug === req.params.slug);
  if (found) {
    res.type("html").send(renderArticleHtml(found, "Express Staging Preview"));
    return;
  }
  res.status(200).type("html").send(`<!DOCTYPE html><html><body><h1>Preview: ${escapeHtml(req.params.slug)}</h1></body></html>`);
});

const server = app.listen(port, "127.0.0.1", () => {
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
