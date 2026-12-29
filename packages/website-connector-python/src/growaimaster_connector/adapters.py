from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .sanitize import sanitize_slug


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class SqliteConnectorStore:
    is_ephemeral = False

    def __init__(
        self,
        db_path: str,
        site_url: str,
        blog_base_path: str = "/blog",
        media_output_dir: Optional[str] = None,
        media_public_prefix: str = "/uploads/gwa",
    ) -> None:
        if db_path != ":memory:":
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        self.site_url = site_url.rstrip("/")
        self.blog_base_path = "/" + blog_base_path.strip("/")
        self.media_output_dir = media_output_dir
        self.media_public_prefix = "/" + media_public_prefix.strip("/")
        if self.media_output_dir:
            Path(self.media_output_dir).mkdir(parents=True, exist_ok=True)
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS gwa_articles (
                    customer_article_id TEXT PRIMARY KEY,
                    external_article_id TEXT NOT NULL UNIQUE,
                    slug TEXT NOT NULL,
                    title TEXT NOT NULL,
                    excerpt TEXT NOT NULL DEFAULT '',
                    content_html TEXT NOT NULL,
                    content_markdown TEXT NOT NULL DEFAULT '',
                    seo_title TEXT NOT NULL DEFAULT '',
                    seo_description TEXT NOT NULL DEFAULT '',
                    canonical_url TEXT,
                    featured_image_url TEXT,
                    featured_image_alt_text TEXT,
                    categories_json TEXT NOT NULL DEFAULT '[]',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    author_name TEXT,
                    status TEXT NOT NULL DEFAULT 'draft',
                    published_url TEXT,
                    published_at TEXT,
                    scheduled_for TEXT,
                    language TEXT NOT NULL DEFAULT 'en',
                    is_test_article INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS gwa_nonces (
                    site_id TEXT NOT NULL,
                    nonce TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (site_id, nonce)
                );
                CREATE TABLE IF NOT EXISTS gwa_idempotency (
                    site_id TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    status_code INTEGER NOT NULL,
                    response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (site_id, idempotency_key)
                );
                """
            )
            self._conn.commit()

    def health_check(self) -> bool:
        with self._lock:
            row = self._conn.execute("SELECT 1 AS ok").fetchone()
            return bool(row and row["ok"] == 1)

    def capabilities(self) -> Dict[str, bool]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": self.media_output_dir is not None,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "asyncProcessing": False,
            "nativeScheduling": False,
        }

    def reserve_nonce(self, site_id: str, nonce: str, timestamp_sec: int, ttl_seconds: int = 600, now_sec: Optional[int] = None) -> bool:
        now = int(time.time()) if now_sec is None else now_sec
        with self._lock:
            self._conn.execute("DELETE FROM gwa_nonces WHERE expires_at <= ?", (now,))
            try:
                self._conn.execute(
                    "INSERT INTO gwa_nonces (site_id, nonce, expires_at, created_at) VALUES (?, ?, ?, ?)",
                    (site_id, nonce, timestamp_sec + ttl_seconds, now),
                )
                self._conn.commit()
                return True
            except sqlite3.IntegrityError:
                self._conn.rollback()
                return False

    def get_idempotency_record(self, site_id: str, key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT status_code, response_json, created_at FROM gwa_idempotency WHERE site_id = ? AND idempotency_key = ? LIMIT 1",
                (site_id, key),
            ).fetchone()
            if not row:
                return None
            return {
                "statusCode": int(row["status_code"]),
                "body": json.loads(row["response_json"]),
                "createdAt": row["created_at"],
            }

    def save_idempotency_record(self, site_id: str, key: str, status_code: int, body: Dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR IGNORE INTO gwa_idempotency (site_id, idempotency_key, status_code, response_json, created_at) VALUES (?, ?, ?, ?, ?)",
                (site_id, key, status_code, json.dumps(body), _utc_iso()),
            )
            self._conn.commit()

    def _map_row(self, row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "externalArticleId": row["external_article_id"],
            "customerArticleId": row["customer_article_id"],
            "slug": row["slug"],
            "title": row["title"],
            "excerpt": row["excerpt"],
            "contentHtml": row["content_html"],
            "contentMarkdown": row["content_markdown"],
            "seoTitle": row["seo_title"],
            "seoDescription": row["seo_description"],
            "canonicalUrl": row["canonical_url"],
            "featuredImageUrl": row["featured_image_url"],
            "featuredImageAltText": row["featured_image_alt_text"],
            "categories": json.loads(row["categories_json"] or "[]"),
            "tags": json.loads(row["tags_json"] or "[]"),
            "status": row["status"],
            "publishedUrl": row["published_url"],
            "publishedAt": row["published_at"],
            "scheduledFor": row["scheduled_for"],
            "language": row["language"],
            "isTestArticle": bool(row["is_test_article"]),
            "updatedAt": row["updated_at"],
        }

    def find_article_by_external_id(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE external_article_id = ? LIMIT 1",
                (external_article_id,),
            ).fetchone()
            return self._map_row(row) if row else None

    def store_featured_image(
        self,
        *,
        external_article_id: str,
        slug: str,
        source_url: str,
        raw_bytes: bytes,
        mime_type: str,
        filename: str,
        alt_text: str,
    ) -> str:
        if not self.media_output_dir:
            return source_url
        ext = Path(filename).suffix or ".png"
        digest = hashlib.sha256(raw_bytes).hexdigest()[:10]
        fname = f"{sanitize_slug(slug)}-{digest}{ext}"
        dest = Path(self.media_output_dir) / fname
        dest.write_bytes(raw_bytes)
        return f"{self.site_url}{self.media_public_prefix}/{fname}"

    def create_article(self, article: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE external_article_id = ? LIMIT 1",
                (article["externalArticleId"],),
            ).fetchone()
            if row:
                return self._map_row(row)
            now = _utc_iso()
            slug = sanitize_slug(article.get("slug") or article["title"])
            cust_id = f"art_{secrets.token_hex(8)}"
            is_test = bool(article.get("isTestArticle", False))
            status = article.get("status", "draft")
            pub_url = (
                f"{self.site_url}{self.blog_base_path}/{slug}"
                if status == "published" and not is_test
                else f"{self.site_url}{self.blog_base_path}/preview/{slug}"
            )
            featured = article.get("featuredImage") or {}
            author = article.get("author") or {}
            self._conn.execute(
                """
                INSERT INTO gwa_articles (
                    customer_article_id, external_article_id, slug, title, excerpt,
                    content_html, content_markdown, seo_title, seo_description, canonical_url,
                    featured_image_url, featured_image_alt_text, categories_json, tags_json,
                    author_name, status, published_url, published_at, scheduled_for, language,
                    is_test_article, updated_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cust_id,
                    article["externalArticleId"],
                    slug,
                    article["title"],
                    article.get("excerpt", ""),
                    article["sanitizedHtml"],
                    article.get("contentMarkdown", ""),
                    article.get("seoTitle") or article["title"],
                    article.get("seoDescription") or article.get("excerpt", ""),
                    article.get("canonicalUrl") or pub_url,
                    article.get("storedFeaturedImageUrl") or featured.get("url"),
                    featured.get("altText"),
                    json.dumps(article.get("categories") or []),
                    json.dumps(article.get("tags") or []),
                    author.get("name") or author.get("brandName"),
                    status,
                    pub_url,
                    article.get("publishedAt") or (now if status == "published" else None),
                    article.get("scheduledFor"),
                    article.get("language", "en"),
                    1 if is_test else 0,
                    now,
                    now,
                ),
            )
            self._conn.commit()
            created = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE external_article_id = ? LIMIT 1",
                (article["externalArticleId"],),
            ).fetchone()
            assert created is not None
            return self._map_row(created)

    def update_article(self, external_article_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE external_article_id = ? LIMIT 1",
                (external_article_id,),
            ).fetchone()
            if not row:
                return None
            existing = self._map_row(row)
            slug = sanitize_slug(patch["slug"]) if patch.get("slug") else existing["slug"]
            status = patch.get("status") or existing["status"]
            pub_url = (
                f"{self.site_url}{self.blog_base_path}/{slug}"
                if status == "published" and not existing["isTestArticle"]
                else existing["publishedUrl"]
            )
            now = _utc_iso()
            self._conn.execute(
                """
                UPDATE gwa_articles SET
                    slug = ?, title = ?, excerpt = ?, content_html = ?, content_markdown = ?,
                    seo_title = ?, seo_description = ?, featured_image_url = ?, categories_json = ?,
                    tags_json = ?, status = ?, published_url = ?, updated_at = ?
                WHERE external_article_id = ?
                """,
                (
                    slug,
                    patch.get("title", existing["title"]),
                    patch.get("excerpt", existing["excerpt"]),
                    patch.get("sanitizedHtml", existing["contentHtml"]),
                    patch.get("contentMarkdown", existing["contentMarkdown"]),
                    patch.get("seoTitle", existing["seoTitle"]),
                    patch.get("seoDescription", existing["seoDescription"]),
                    patch.get("storedFeaturedImageUrl", existing["featuredImageUrl"]),
                    json.dumps(patch.get("categories", existing["categories"])),
                    json.dumps(patch.get("tags", existing["tags"])),
                    status,
                    pub_url,
                    now,
                    external_article_id,
                ),
            )
            self._conn.commit()
            updated = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE external_article_id = ? LIMIT 1",
                (external_article_id,),
            ).fetchone()
            return self._map_row(updated) if updated else None

    def list_public_articles(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE is_test_article = 0 AND status = 'published' ORDER BY created_at DESC"
            ).fetchall()
            return [self._map_row(r) for r in rows]

    def get_public_article_by_slug(self, slug: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM gwa_articles WHERE slug = ? AND is_test_article = 0 AND status = 'published' LIMIT 1",
                (slug,),
            ).fetchone()
            return self._map_row(row) if row else None

    def delete_article(self, external_article_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "DELETE FROM gwa_articles WHERE external_article_id = ?",
                (external_article_id,),
            )
            self._conn.commit()
            return cur.rowcount > 0

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class CustomCallbackAdapter:
    """Thin adapter wrapper for custom Django ORM or SQLAlchemy repositories."""

    def __init__(
        self,
        *,
        find_fn: Callable[[str], Optional[Dict[str, Any]]],
        create_fn: Callable[[Dict[str, Any]], Dict[str, Any]],
        update_fn: Callable[[str, Dict[str, Any]], Optional[Dict[str, Any]]],
        delete_fn: Optional[Callable[[str], bool]] = None,
        health_fn: Optional[Callable[[], bool]] = None,
        store_image_fn: Optional[Callable[..., str]] = None,
    ) -> None:
        self.find_article_by_external_id = find_fn
        self.create_article = create_fn
        self.update_article = update_fn
        if delete_fn is not None:
            self.delete_article = delete_fn
        self.health_check = health_fn or (lambda: True)
        self.store_featured_image = store_image_fn

    def capabilities(self) -> Dict[str, bool]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": self.store_featured_image is not None,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "asyncProcessing": False,
            "nativeScheduling": False,
        }
