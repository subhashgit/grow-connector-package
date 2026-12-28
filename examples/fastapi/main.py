from __future__ import annotations

import html
import json
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse
from growwithai_connector import (
    ConnectorCredentials,
    ConnectorRouter,
    SqliteConnectorStore,
    create_fastapi_router,
)

PORT = int(os.environ.get("PORT", "4105"))
SITE_URL = os.environ.get("SITE_URL", f"http://127.0.0.1:{PORT}").rstrip("/")
DB_PATH = os.environ.get("DB_PATH", str(Path(__file__).resolve().parent / ".data/fastapi-blog.sqlite"))
MEDIA_DIR = os.environ.get("MEDIA_DIR", str(Path(__file__).resolve().parent / ".data/uploads"))

store = SqliteConnectorStore(
    db_path=DB_PATH,
    site_url=SITE_URL,
    blog_base_path="/blog",
    media_output_dir=MEDIA_DIR,
    media_public_prefix="/uploads/gwa",
)

credentials = ConnectorCredentials(
    site_id=os.environ.get("GROWWITHAI_SITE_ID", ""),
    key_id=os.environ.get("GROWWITHAI_KEY_ID", ""),
    signing_secret=os.environ.get("GROWWITHAI_SIGNING_SECRET", ""),
    secondary_key_id=os.environ.get("GROWWITHAI_SECONDARY_KEY_ID") or None,
    secondary_signing_secret=os.environ.get("GROWWITHAI_SECONDARY_SIGNING_SECRET") or None,
    secondary_expires_at=os.environ.get("GROWWITHAI_SECONDARY_EXPIRES_AT") or None,
)

connector = ConnectorRouter(
    credentials=credentials,
    adapter=store,
    nonce_store=store,
    idempotency_store=store,
    framework="fastapi",
    require_https=os.environ.get("GWA_REQUIRE_HTTPS", "true").lower() != "false",
    allow_ephemeral_nonce_store=False,
    skip_media_fetch_ssrf_in_tests=os.environ.get("GWA_ALLOW_LOCAL_MEDIA_FETCH", "").lower() == "true",
)

app = FastAPI(title="GrowWithAI FastAPI Staging Blog")
app.include_router(create_fastapi_router(connector))


@app.get("/uploads/gwa/{filename}")
async def uploaded_media(filename: str):
    safe = Path(filename).name
    target = Path(MEDIA_DIR) / safe
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Media not found")
    return FileResponse(target)


@app.get("/blog", response_class=HTMLResponse)
async def blog_index() -> HTMLResponse:
    rows = store.list_public_articles()
    items = "".join(
        f'<li><a href="/blog/{html.escape(r["slug"])}">{html.escape(r["title"])}</a></li>'
        for r in rows
    )
    return HTMLResponse(f"<!DOCTYPE html><html><body><h1>FastAPI Staging Blog</h1><ul>{items}</ul></body></html>")


@app.get("/blog/{slug}", response_class=HTMLResponse)
async def blog_detail(slug: str) -> HTMLResponse:
    article = store.get_public_article_by_slug(slug)
    if not article:
        raise HTTPException(status_code=404, detail="Article not found")
    canonical = (
        f'<link rel="canonical" href="{html.escape(article["canonicalUrl"])}" />'
        if article.get("canonicalUrl")
        else ""
    )
    img = (
        f'<img src="{html.escape(article["featuredImageUrl"])}" alt="{html.escape(article.get("featuredImageAltText") or article["title"])}" />'
        if article.get("featuredImageUrl")
        else ""
    )
    return HTMLResponse(
        f"""<!DOCTYPE html>
<html lang="{html.escape(article.get("language") or "en")}">
<head>
  <meta charset="utf-8" />
  <title>{html.escape(article.get("seoTitle") or article["title"])} | FastAPI Staging</title>
  <meta name="description" content="{html.escape(article.get("seoDescription") or article.get("excerpt") or "")}" />
  {canonical}
</head>
<body>
  <main>
    <article data-framework="fastapi" data-external-id="{html.escape(article["externalArticleId"])}">
      <h1>{html.escape(article["title"])}</h1>
      <p>{html.escape(article.get("excerpt") or "")}</p>
      {img}
      <div class="gwa-content">{article["contentHtml"]}</div>
    </article>
  </main>
</body>
</html>"""
    )
