from __future__ import annotations

import html
import os
from pathlib import Path

from django.http import FileResponse, Http404, HttpResponse
from django.urls import path
from growwithai_connector import (
    ConnectorCredentials,
    ConnectorRouter,
    SqliteConnectorStore,
    create_django_urlpatterns,
)

BASE_DIR = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("PORT", "4106"))
SITE_URL = os.environ.get("SITE_URL", f"http://127.0.0.1:{PORT}").rstrip("/")
DB_PATH = os.environ.get("DB_PATH", str(BASE_DIR / ".data/django-blog.sqlite"))
MEDIA_DIR = os.environ.get("MEDIA_DIR", str(BASE_DIR / ".data/uploads"))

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
    framework="django",
    require_https=os.environ.get("GWA_REQUIRE_HTTPS", "true").lower() != "false",
    allow_ephemeral_nonce_store=False,
    skip_media_fetch_ssrf_in_tests=os.environ.get("GWA_ALLOW_LOCAL_MEDIA_FETCH", "").lower() == "true",
)


def uploaded_media(_request, filename: str):
    safe = Path(filename).name
    target = Path(MEDIA_DIR) / safe
    if not target.is_file():
        raise Http404("Media not found")
    return FileResponse(open(target, "rb"), content_type="image/png")


def blog_index(_request):
    rows = store.list_public_articles()
    items = "".join(
        f'<li><a href="/blog/{html.escape(r["slug"])}">{html.escape(r["title"])}</a></li>'
        for r in rows
    )
    return HttpResponse(
        f"<!DOCTYPE html><html><body><h1>Django Staging Blog</h1><ul>{items}</ul></body></html>",
        content_type="text/html; charset=utf-8",
    )


def blog_detail(_request, slug: str):
    article = store.get_public_article_by_slug(slug)
    if not article:
        return HttpResponse("<h1>Article Not Found</h1>", status=404, content_type="text/html; charset=utf-8")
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
    return HttpResponse(
        f"""<!DOCTYPE html>
<html lang="{html.escape(article.get("language") or "en")}">
<head>
  <meta charset="utf-8" />
  <title>{html.escape(article.get("seoTitle") or article["title"])} | Django Staging</title>
  <meta name="description" content="{html.escape(article.get("seoDescription") or article.get("excerpt") or "")}" />
  {canonical}
</head>
<body>
  <main>
    <article data-framework="django" data-external-id="{html.escape(article["externalArticleId"])}">
      <h1>{html.escape(article["title"])}</h1>
      <p>{html.escape(article.get("excerpt") or "")}</p>
      {img}
      <div class="gwa-content">{article["contentHtml"]}</div>
    </article>
  </main>
</body>
</html>""",
        content_type="text/html; charset=utf-8",
    )


urlpatterns = [
    *create_django_urlpatterns(connector),
    path("uploads/gwa/<str:filename>", uploaded_media),
    path("blog", blog_index),
    path("blog/<str:slug>", blog_detail),
]
