from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from .sanitize import sanitize_html, sanitize_slug

SYSTEM_TABLE_PATTERNS = [
    re.compile(r"^gwa_"),
    re.compile(r"^_prisma"),
    re.compile(r"^drizzle"),
    re.compile(r"^migrations?$"),
    re.compile(r"^schema_migrations$"),
    re.compile(r"^alembic"),
    re.compile(r"^django_(?!.*post|.*blog|.*article)"),
    re.compile(r"^auth_"),
    re.compile(r"^(users?|sessions?|accounts?|tokens?|audit_logs?|jobs?|queues?|cache)$"),
]

BLOG_TABLE_WEIGHTS = [
    (re.compile(r"^(blog_?posts?|blog_?articles?|posts?|articles?)$", re.I), 48, "exact_blog_table_name"),
    (re.compile(r"(blog|post|article|editorial|journal|news|story|publication)", re.I), 32, "blog_semantic_table_name"),
    (re.compile(r"(content|pages?|entries?)", re.I), 16, "content_semantic_table_name"),
]

CANONICAL_SYNONYMS: Dict[str, List[str]] = {
    "title": ["title", "headline", "post_title", "article_title", "heading", "name", "subject", "h1"],
    "slug": ["slug", "url_slug", "permalink", "path_slug", "post_slug", "handle", "uri_slug"],
    "contentHtml": ["content_html", "body_html", "html_content", "content", "body", "article_body", "rich_text", "html"],
    "contentMarkdown": ["content_markdown", "markdown", "md_content", "body_markdown", "markdown_body", "raw_markdown"],
    "excerpt": ["excerpt", "summary", "short_description", "short_desc", "teaser", "subtitle", "lead", "abstract"],
    "seoTitle": ["seo_title", "meta_title", "og_title", "search_title"],
    "seoDescription": ["seo_description", "meta_description", "meta_desc", "og_description", "search_description"],
    "canonicalUrl": ["canonical_url", "canonical_link", "canonical"],
    "featuredImageUrl": ["featured_image_url", "featured_image", "cover_image_url", "cover_image", "cover_url", "hero_image", "hero_img", "thumbnail_url", "image_url", "image"],
    "featuredImageAlt": ["featured_image_alt", "featured_image_alt_text", "cover_image_alt", "cover_alt", "image_alt", "alt_text"],
    "status": ["status", "publish_status", "publishing_status", "state", "post_status", "article_status", "is_published", "published"],
    "publishedAt": ["published_at", "pub_date", "publish_date", "released_at"],
    "scheduledFor": ["scheduled_for", "scheduled_at", "publish_at"],
    "language": ["language", "locale", "lang", "language_code"],
    "schemaJsonLd": ["schema_json_ld", "json_ld", "structured_data", "schema_org"],
    "externalId": ["external_article_id", "external_id", "gwa_external_id", "source_id"],
    "authorId": ["author_id", "user_id", "writer_id", "created_by", "created_by_id", "author_ref"],
    "authorName": ["author_name", "author", "writer_name", "byline"],
    "categoryId": ["category_id", "cat_id", "primary_category_id", "topic_id"],
    "categoryName": ["category_name", "category", "primary_category", "section"],
    "tags": ["tags", "tag_list", "keywords", "topics", "labels"],
    "createdAt": ["created_at"],
    "updatedAt": ["updated_at"],
}


def _norm(name: str) -> str:
    return re.sub(r"_+", "_", re.sub(r"[^a-z0-9]", "_", name.strip().lower())).strip("_")


def _norm_compact(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.strip().lower())


def _safe_ident(ident: str) -> str:
    cleaned = ident.strip()
    if not re.match(r"^[A-Za-z_][A-Za-z0-9_.]*$", cleaned):
        raise ValueError(f"Unsafe SQL identifier: {ident}")
    return cleaned


def _q_sqlite(ident: str) -> str:
    base = _safe_ident(ident).split(".")[-1]
    return '"' + base.replace('"', '""') + '"'


def _q_pg(ident: str) -> str:
    return ".".join('"' + p.replace('"', '""') + '"' for p in _safe_ident(ident).split("."))


def _map_sql_type(raw_type: str) -> str:
    t = (raw_type or "text").lower()
    if "bool" in t or "tinyint(1)" in t:
        return "boolean"
    if any(k in t for k in ("bigint", "smallint", "integer", "int", "serial")) and "interval" not in t:
        return "integer"
    if any(k in t for k in ("numeric", "decimal", "real", "double", "float")):
        return "float"
    if "json" in t:
        return "json"
    if any(k in t for k in ("timestamp", "datetime", "date")):
        return "datetime"
    if t.endswith("[]") or t == "array":
        return "array"
    if any(k in t for k in ("text", "clob", "longtext", "mediumtext")):
        return "text"
    if "uuid" in t:
        return "uuid"
    return "string"


def compute_schema_version_hash(models: Sequence[Dict[str, Any]] | Dict[str, Any]) -> str:
    model_list = [models] if isinstance(models, dict) else list(models)
    canonical = []
    for m in sorted(model_list, key=lambda x: str(x.get("tableName", ""))):
        fields = []
        for f in sorted(m.get("fields", []), key=lambda x: str(x.get("name", ""))):
            fk = f.get("foreignKey")
            fields.append(
                {
                    "name": f.get("name"),
                    "dataType": f.get("dataType"),
                    "rawType": f.get("rawType", ""),
                    "nullable": bool(f.get("nullable", True)),
                    "hasDefault": bool(f.get("hasDefault", False)),
                    "isPrimaryKey": bool(f.get("isPrimaryKey", False)),
                    "isUnique": bool(f.get("isUnique", False)),
                    "maxLength": f.get("maxLength"),
                    "enumValues": sorted(list(f.get("enumValues") or [])),
                    "fk": f"{fk['targetTable']}.{fk['targetColumn']}" if fk else None,
                }
            )
        canonical.append({"tableName": m.get("tableName"), "fields": fields})
    return hashlib.sha256(json.dumps(canonical, separators=(",", ":"), sort_keys=False).encode("utf-8")).hexdigest()


def score_and_rank_blog_models(raw_models: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    scored: List[Dict[str, Any]] = []
    for m in raw_models:
        score = 0
        signals = list(m.get("matchedSignals") or [])
        base_name = str(m.get("tableName", "")).split(".")[-1]
        if any(p.match(base_name) for p in SYSTEM_TABLE_PATTERNS):
            score -= 60
            signals.append("system_or_connector_table_penalty")
        for rx, pts, sig in BLOG_TABLE_WEIGHTS:
            if rx.search(base_name):
                score += pts
                signals.append(sig)
                break
        norms = set()
        for f in m.get("fields", []):
            norms.add(_norm(f["name"]))
            norms.add(_norm_compact(f["name"]))

        def has_syn(key: str) -> bool:
            return any(_norm(s) in norms or _norm_compact(s) in norms for s in CANONICAL_SYNONYMS.get(key, []))

        for cond, pts, sig in [
            (has_syn("title"), 18, "has_title_field"),
            (has_syn("slug"), 18, "has_slug_field"),
            (has_syn("contentHtml") or has_syn("contentMarkdown"), 22, "has_body_content_field"),
            (has_syn("status") or has_syn("publishedAt"), 10, "has_publish_lifecycle_field"),
            (has_syn("seoTitle") or has_syn("seoDescription"), 8, "has_seo_fields"),
            (has_syn("featuredImageUrl"), 6, "has_media_field"),
            (has_syn("authorId") or has_syn("authorName"), 5, "has_author_field"),
        ]:
            if cond:
                score += pts
                signals.append(sig)
        scored.append({**m, "confidenceScore": max(0, min(100, score)), "matchedSignals": list(dict.fromkeys(signals))})
    scored.sort(key=lambda x: x["confidenceScore"], reverse=True)
    return scored


def match_field_for_canonical(canon_key: str, fields: List[Dict[str, Any]]) -> Optional[Tuple[Dict[str, Any], int]]:
    syns = CANONICAL_SYNONYMS.get(canon_key, [])
    for idx, syn in enumerate(syns):
        sn, sc = _norm(syn), _norm_compact(syn)
        for f in fields:
            if _norm(f["name"]) == sn or _norm_compact(f["name"]) == sc:
                return f, max(60, 100 - idx * 4)
    for syn in syns[:4]:
        sc = _norm_compact(syn)
        if len(sc) < 4:
            continue
        for f in fields:
            if not f.get("isPrimaryKey") and sc in _norm_compact(f["name"]):
                return f, 68
    return None


def suggest_status_translations(model: Dict[str, Any]) -> Dict[str, Any]:
    hit = match_field_for_canonical("status", model.get("fields", []))
    if not hit:
        return {}
    f = hit[0]
    dt = str(f.get("dataType", "string")).lower()
    if dt == "boolean" or f["name"].lower().startswith("is_"):
        return {"draft": False, "published": True, "scheduled": False}
    if dt == "integer":
        return {"draft": 0, "published": 1, "scheduled": 2}
    enums = f.get("enumValues") or []
    if enums:
        def pick(cands: List[str]) -> str:
            for e in enums:
                if e.lower() in cands:
                    return e
            return enums[0]
        return {
            "draft": pick(["draft", "unpublished", "pending"]),
            "published": pick(["published", "publish", "live", "active"]),
            "scheduled": pick(["scheduled", "queued", "draft"]),
        }
    return {"draft": "draft", "published": "published", "scheduled": "scheduled"}


def suggest_relationships(model: Dict[str, Any], all_models: List[Dict[str, Any]]) -> Dict[str, Any]:
    rels: Dict[str, Any] = {}
    fields = model.get("fields", [])
    by_table = {_norm_compact(str(m["tableName"]).split(".")[-1]): m for m in all_models}

    author_fk = next(
        (f for f in fields if f.get("foreignKey") and re.search(r"author|user|writer|creator", f["name"] + " " + f["foreignKey"]["targetTable"], re.I)),
        None,
    )
    if author_fk:
        fk = author_fk["foreignKey"]
        tm = by_table.get(_norm_compact(fk["targetTable"].split(".")[-1]))
        match_col = "email" if tm and any(x["name"] == "email" for x in tm["fields"]) else "name"
        rels["author"] = {
            "strategy": "lookup_or_create",
            "targetTable": fk["targetTable"],
            "foreignKeyField": author_fk["name"],
            "matchField": match_col,
        }
    else:
        auth_txt = match_field_for_canonical("authorName", fields)
        if auth_txt:
            rels["author"] = {"strategy": "text_column"}

    cat_fk = next(
        (f for f in fields if f.get("foreignKey") and re.search(r"categor|topic|section", f["name"] + " " + f["foreignKey"]["targetTable"], re.I)),
        None,
    )
    if cat_fk:
        fk = cat_fk["foreignKey"]
        rels["category"] = {
            "strategy": "lookup_or_create",
            "targetTable": fk["targetTable"],
            "foreignKeyField": cat_fk["name"],
            "matchField": "slug",
            "allowCreate": True,
        }

    join_tag = next(
        (
            m
            for m in all_models
            if re.search(r"(post|article|blog).*tags?|tags?.*(post|article|blog)", str(m["tableName"]), re.I)
            and any(f.get("foreignKey") for f in m.get("fields", []))
        ),
        None,
    )
    if join_tag:
        l_fk = next((f for f in join_tag["fields"] if f.get("foreignKey") and _norm_compact(f["foreignKey"]["targetTable"]) == _norm_compact(model["tableName"])), None)
        t_fk = next((f for f in join_tag["fields"] if f.get("foreignKey") and f is not l_fk and re.search(r"tag", f["name"] + " " + f["foreignKey"]["targetTable"], re.I)), None)
        if l_fk and t_fk:
            rels["tags"] = {
                "strategy": "many_to_many",
                "joinTable": join_tag["tableName"],
                "targetTable": t_fk["foreignKey"]["targetTable"],
                "localKey": l_fk["name"],
                "foreignKey": t_fk["name"],
                "tagNameField": "name",
                "tagSlugField": "slug",
                "allowCreate": True,
            }
    return rels


def suggest_field_mapping(model: Dict[str, Any], all_models: List[Dict[str, Any]]) -> Dict[str, Any]:
    keys = [
        "title", "slug", "contentHtml", "contentMarkdown", "excerpt", "status",
        "seoTitle", "seoDescription", "canonicalUrl", "featuredImageUrl", "featuredImageAlt",
        "publishedAt", "scheduledFor", "language", "schemaJsonLd", "externalId",
        "authorId", "authorName", "categoryId", "categoryName", "tags", "createdAt", "updatedAt",
    ]
    used: set[str] = set()
    fields_map: Dict[str, Any] = {}
    confs: List[int] = []
    for k in keys:
        hit = match_field_for_canonical(k, model.get("fields", []))
        if not hit:
            continue
        f, conf = hit
        if f["name"] in used and k not in ("authorId", "categoryId"):
            continue
        used.add(f["name"])
        transform = "boolean_flag" if (f.get("dataType") == "boolean" and k == "status") else ("json_stringify" if f.get("dataType") == "json" and k in ("schemaJsonLd", "tags") else "direct")
        fields_map[k] = {"targetField": f["name"], "transform": transform, "confidence": conf, "source": "auto"}
        confs.append(conf)

    defaults: Dict[str, Any] = {}
    for f in model.get("fields", []):
        if f.get("isPrimaryKey") or f.get("nullable", True) or f.get("hasDefault", False) or f["name"] in used or f.get("foreignKey"):
            continue
        if f.get("enumValues"):
            defaults[f["name"]] = f["enumValues"][0]
        elif f.get("dataType") == "boolean":
            defaults[f["name"]] = False
        elif f["name"].lower() in ("locale", "language", "lang"):
            defaults[f["name"]] = "en"

    return {
        "mappingMode": "auto",
        "targetModel": model["name"],
        "targetTable": model["tableName"],
        "schemaVersionHash": compute_schema_version_hash(model),
        "confidenceScore": round(sum(confs) / len(confs)) if confs else 0,
        "fields": fields_map,
        "statusTranslations": suggest_status_translations(model),
        "relationshipMapping": suggest_relationships(model, all_models),
        "defaultValues": defaults,
    }


def _coerce_value(field: Dict[str, Any], raw_val: Any, canon_key: str, status_translations: Optional[Mapping[str, Any]]) -> Tuple[bool, Any, str]:
    if raw_val is None:
        if field.get("nullable", True):
            return True, None, ""
        return False, None, f"Target field '{field['name']}' is NOT NULL."
    val = raw_val
    if canon_key == "status" and status_translations and isinstance(raw_val, str):
        lk = raw_val.lower()
        if lk in status_translations:
            val = status_translations[lk]
    dt = str(field.get("dataType", "string")).lower()
    if dt == "boolean":
        if isinstance(val, bool):
            return True, val, ""
        if val in (1, "true", "published"):
            return True, True, ""
        if val in (0, "false", "draft", "scheduled"):
            return True, False, ""
        return False, None, f"Cannot coerce '{val}' to boolean for '{field['name']}'."
    if dt in ("integer", "float"):
        try:
            num = int(val) if dt == "integer" and not isinstance(val, bool) else float(val)
            return True, num, ""
        except Exception:
            return False, None, f"Expected numeric value for '{field['name']}'."
    if dt == "json":
        if isinstance(val, (dict, list)):
            return True, val, ""
        if isinstance(val, str):
            try:
                return True, json.loads(val), ""
            except Exception:
                return False, None, f"Invalid JSON value for '{field['name']}'."
        return False, None, f"Expected JSON object/array for '{field['name']}'."
    enums = field.get("enumValues") or []
    if enums and str(val) not in enums:
        return False, None, f"Value '{val}' not in enum {enums} for '{field['name']}'."
    if isinstance(val, dict):
        return True, json.dumps(val), ""
    return True, val, ""


def build_and_validate_native_payload(
    *,
    model: Dict[str, Any],
    all_models: List[Dict[str, Any]],
    mapping: Mapping[str, Any],
    relationship_mapping: Optional[Mapping[str, Any]] = None,
    status_translations: Optional[Mapping[str, Any]] = None,
    default_values: Optional[Mapping[str, Any]] = None,
    expected_schema_hash: Optional[str] = None,
    sample_article: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    curr_hash = compute_schema_version_hash(model)
    drift = bool(expected_schema_hash and expected_schema_hash != curr_hash)
    field_by_name = {f["name"]: f for f in model.get("fields", [])}
    sample = {
        "externalArticleId": "sample-gwa-art-001",
        "title": "How Automated AI Publishing Works",
        "slug": sanitize_slug(str((sample_article or {}).get("slug") or (sample_article or {}).get("title") or "how-automated-ai-publishing-works")),
        "contentHtml": sanitize_html(str((sample_article or {}).get("contentHtml") or "<p>Sample validated native article.</p>")),
        "contentMarkdown": str((sample_article or {}).get("contentMarkdown") or "Sample validated native article."),
        "excerpt": str((sample_article or {}).get("excerpt") or "Summary excerpt."),
        "status": str((sample_article or {}).get("status") or "published"),
        "seoTitle": str((sample_article or {}).get("seoTitle") or "SEO Title"),
        "seoDescription": str((sample_article or {}).get("seoDescription") or "Meta description."),
        "canonicalUrl": (sample_article or {}).get("canonicalUrl") or "https://example.com/blog/sample",
        "featuredImageUrl": ((sample_article or {}).get("featuredImage") or {}).get("url") if isinstance((sample_article or {}).get("featuredImage"), dict) else (sample_article or {}).get("featuredImageUrl"),
        "publishedAt": (sample_article or {}).get("publishedAt") or datetime.now(timezone.utc).isoformat(),
        "language": (sample_article or {}).get("language") or "en",
        "schemaJsonLd": (sample_article or {}).get("schemaJsonLd") or {"@context": "https://schema.org"},
        "authorName": (sample_article or {}).get("authorName") or "GrowAImaster Editorial",
        "categoryName": ((sample_article or {}).get("categories") or ["Guides"])[0] if isinstance((sample_article or {}).get("categories"), list) and (sample_article or {}).get("categories") else "Guides",
        "tags": (sample_article or {}).get("tags") or ["growth", "seo"],
        **(dict(sample_article) if sample_article else {}),
    }

    errors: List[str] = []
    warnings: List[str] = []
    required_missing: List[str] = []
    type_mismatches: List[Dict[str, str]] = []
    fk_issues: List[str] = []
    dry_run: Dict[str, Any] = {}
    dry_rel_ops: List[Dict[str, Any]] = []
    mapped_targets: set[str] = set()

    for c_key, entry in (mapping or {}).items():
        t_field_name = entry if isinstance(entry, str) else (entry.get("targetField") if isinstance(entry, dict) else None)
        if not t_field_name:
            continue
        f_def = field_by_name.get(t_field_name)
        if not f_def:
            errors.append(f"Mapped target field '{t_field_name}' does not exist on '{model['tableName']}'.")
            continue
        mapped_targets.add(t_field_name)
        cand = sample.get(c_key, entry.get("defaultValue") if isinstance(entry, dict) else None)
        if cand is None and c_key not in sample:
            continue
        if c_key == "contentHtml" and isinstance(cand, str):
            cand = sanitize_html(cand)
        if c_key == "slug" and isinstance(cand, str):
            cand = sanitize_slug(cand)
        ok, coerced, err = _coerce_value(f_def, cand, c_key, status_translations)
        if not ok:
            type_mismatches.append({"targetField": t_field_name, "expectedType": str(f_def.get("rawType") or f_def.get("dataType")), "actualType": type(cand).__name__, "reason": err})
            errors.append(err)
        else:
            dry_run[t_field_name] = coerced

    for col, def_val in (default_values or {}).items():
        f_def = field_by_name.get(col)
        if not f_def:
            warnings.append(f"Default value configured for unknown field '{col}'.")
            continue
        mapped_targets.add(col)
        ok, coerced, err = _coerce_value(f_def, def_val, col, status_translations)
        if not ok:
            errors.append(err)
        elif col not in dry_run:
            dry_run[col] = coerced

    rels = dict(relationship_mapping or {})
    for role, default_val in [("author", sample["authorName"]), ("category", sample["categoryName"])]:
        cfg = rels.get(role)
        if isinstance(cfg, dict) and cfg.get("strategy") not in (None, "none") and cfg.get("foreignKeyField"):
            fk_col = cfg["foreignKeyField"]
            if fk_col not in field_by_name:
                fk_issues.append(f"{role.title()} FK field '{fk_col}' not found on '{model['tableName']}'.")
            else:
                mapped_targets.add(fk_col)
                if cfg.get("strategy") == "fixed_id":
                    fixed = cfg.get(f"default{role.title()}Id")
                    if not fixed:
                        fk_issues.append(f"{role.title()} fixed_id missing ID.")
                    else:
                        dry_run[fk_col] = fixed
                else:
                    dry_rel_ops.append({"type": "resolve_or_create_fk", "role": role, "targetTable": cfg.get("targetTable"), "foreignKeyField": fk_col, "value": default_val})
                    dry_run[fk_col] = f"<resolved_{role}_id>"

    if fk_issues:
        errors.extend(fk_issues)

    for f in model.get("fields", []):
        if f.get("isPrimaryKey") or f.get("nullable", True) or f.get("hasDefault", False):
            continue
        if f["name"] not in mapped_targets:
            if f["name"].lower() in ("created_at", "updated_at", "createdat", "updatedat"):
                dry_run[f["name"]] = datetime.now(timezone.utc).isoformat()
                continue
            required_missing.append(f["name"])
            errors.append(f"Required column '{f['name']}' (NOT NULL without default) is unmapped and has no defaultValue.")

    return {
        "ok": len(errors) == 0,
        "valid": len(errors) == 0,
        "targetModel": model["name"],
        "schemaVersionHash": curr_hash,
        "driftDetected": drift,
        "requiredMissing": required_missing,
        "typeMismatches": type_mismatches,
        "fkIssues": fk_issues,
        "errors": errors,
        "warnings": warnings,
        "dryRunRecord": dry_run,
        "dryRunRelationalOps": dry_rel_ops,
    }


def _build_public_url(site_url: str, blog_base_path: str, slug: str) -> str:
    return f"{site_url.rstrip('/')}/{blog_base_path.strip('/')}/{sanitize_slug(slug)}"


def _reverse_status(raw: Any, translations: Optional[Mapping[str, Any]]) -> str:
    if isinstance(raw, bool):
        return "published" if raw else "draft"
    if isinstance(raw, int):
        return "published" if raw == 1 else "draft"
    if translations:
        for k, v in translations.items():
            if v == raw and k in ("draft", "published", "scheduled"):
                return k
    s = str(raw or "draft").lower()
    if s in ("published", "live", "publish", "active"):
        return "published"
    if s in ("scheduled", "future"):
        return "scheduled"
    return "draft"


class SqliteNativeBlogAdapter:
    """Real SQLite native-schema discovery & publishing adapter (single source of truth in customer tables)."""

    is_ephemeral = False
    storage_mode = "native"
    database_type = "sqlite"
    orm_adapter = "sqlite"

    def __init__(
        self,
        db_path: str,
        site_url: str,
        blog_base_path: str = "/blog",
        media_output_dir: Optional[str] = None,
        media_public_prefix: str = "/api/growaimaster/v1/media",
        active_mapping: Optional[Dict[str, Any]] = None,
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
        self._active_mapping = active_mapping
        if self.media_output_dir:
            Path(self.media_output_dir).mkdir(parents=True, exist_ok=True)
        self._init_connector_meta_tables()

    def _init_connector_meta_tables(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                PRAGMA foreign_keys = ON;
                CREATE TABLE IF NOT EXISTS gwa_native_article_links (
                    external_article_id TEXT PRIMARY KEY,
                    target_table TEXT NOT NULL,
                    native_record_id TEXT NOT NULL,
                    slug TEXT NOT NULL,
                    mapping_version_hash TEXT,
                    updated_at TEXT NOT NULL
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

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def set_active_mapping(self, mapping: Optional[Dict[str, Any]]) -> None:
        self._active_mapping = mapping

    def health_check(self) -> bool:
        with self._lock:
            r = self._conn.execute("SELECT 1 AS ok").fetchone()
            return bool(r and r["ok"] == 1)

    def capabilities(self) -> Dict[str, Any]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "deleteArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": self.media_output_dir is not None,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "asyncProcessing": False,
            "nativeScheduling": False,
            "schemaDiscovery": True,
            "nativeMapping": True,
        }

    def reserve_nonce(self, site_id: str, nonce: str, timestamp_sec: int, ttl_seconds: int = 600, now_sec: Optional[int] = None) -> bool:
        import time
        now_i = now_sec if now_sec is not None else int(time.time())
        exp = timestamp_sec + ttl_seconds
        with self._lock:
            self._conn.execute("DELETE FROM gwa_nonces WHERE expires_at <= ?", (now_i,))
            cur = self._conn.execute(
                "INSERT OR IGNORE INTO gwa_nonces (site_id, nonce, expires_at, created_at) VALUES (?, ?, ?, ?)",
                (site_id, nonce, exp, now_i),
            )
            self._conn.commit()
            return cur.rowcount == 1

    def get_idempotency_record(self, site_id: str, key: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                "SELECT status_code, response_json, created_at FROM gwa_idempotency WHERE site_id = ? AND idempotency_key = ?",
                (site_id, key),
            ).fetchone()
            if not row:
                return None
            return {"statusCode": int(row["status_code"]), "body": json.loads(row["response_json"]), "createdAt": row["created_at"]}

    def save_idempotency_record(self, site_id: str, key: str, status_code: int, body: Dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR IGNORE INTO gwa_idempotency (site_id, idempotency_key, status_code, response_json, created_at) VALUES (?, ?, ?, ?, ?)",
                (site_id, key, status_code, json.dumps(body), datetime.now(timezone.utc).isoformat()),
            )
            self._conn.commit()

    def _introspect_models(self) -> List[Dict[str, Any]]:
        with self._lock:
            tables = [r["name"] for r in self._conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()]
            models: List[Dict[str, Any]] = []
            for t in tables:
                cols = self._conn.execute(f"PRAGMA table_info({_q_sqlite(t)})").fetchall()
                fks = self._conn.execute(f"PRAGMA foreign_key_list({_q_sqlite(t)})").fetchall()
                fk_by_col = {
                    fk["from"]: {"targetTable": fk["table"], "targetColumn": fk["to"] or "id", "relationType": "many_to_one"}
                    for fk in fks
                }
                rels = [
                    {
                        "name": fk["table"],
                        "relationType": "belongsTo",
                        "localField": fk["from"],
                        "targetModel": fk["table"],
                        "targetTable": fk["table"],
                        "foreignKeyColumn": fk["from"],
                    }
                    for fk in fks
                ]
                fields = []
                for c in cols:
                    raw_t = c["type"] or "TEXT"
                    is_pk = int(c["pk"]) > 0
                    is_auto_int = is_pk and "int" in raw_t.lower()
                    fields.append(
                        {
                            "name": c["name"],
                            "dbColumn": c["name"],
                            "dataType": _map_sql_type(raw_t),
                            "rawType": raw_t,
                            "nullable": int(c["notnull"]) == 0 and not is_pk,
                            "hasDefault": c["dflt_value"] is not None or is_auto_int,
                            "defaultValue": c["dflt_value"],
                            "isPrimaryKey": is_pk,
                            "isUnique": is_pk,
                            "foreignKey": fk_by_col.get(c["name"]),
                        }
                    )
                models.append({"name": t, "tableName": t, "confidenceScore": 0, "matchedSignals": [], "fields": fields, "relationships": rels})
            return score_and_rank_blog_models(models)

    def discover_schema(self) -> Dict[str, Any]:
        ranked = self._introspect_models()
        top = next((m for m in ranked if m["confidenceScore"] >= 25), ranked[0] if ranked else None)
        sugg = suggest_field_mapping(top, ranked) if top else None
        return {
            "ok": True,
            "storageMode": "native",
            "databaseType": "sqlite",
            "ormAdapter": "sqlite",
            "schemaVersionHash": compute_schema_version_hash(ranked),
            "candidateModels": ranked,
            "recommendedModel": top["tableName"] if top else None,
            "suggestedMapping": sugg,
            "suggestedRelationships": sugg["relationshipMapping"] if sugg else {},
            "suggestedStatusTranslations": sugg["statusTranslations"] if sugg else {},
            "discoveredAt": datetime.now(timezone.utc).isoformat(),
        }

    def validate_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        models = self._introspect_models()
        target_name = str(req.get("targetModel") or "")
        target = next((m for m in models if m["tableName"] == target_name or m["name"] == target_name), None)
        if not target:
            return {
                "ok": False,
                "valid": False,
                "targetModel": target_name,
                "schemaVersionHash": compute_schema_version_hash(models),
                "driftDetected": True,
                "requiredMissing": [],
                "typeMismatches": [],
                "fkIssues": [],
                "errors": [f"Target table '{target_name}' does not exist."],
                "warnings": [],
            }
        return build_and_validate_native_payload(
            model=target,
            all_models=models,
            mapping=req.get("mapping") or {},
            relationship_mapping=req.get("relationshipMapping"),
            status_translations=req.get("statusTranslations"),
            default_values=req.get("defaultValues"),
            expected_schema_hash=req.get("schemaVersionHash"),
            sample_article=req.get("sampleArticle"),
        )

    def preview_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        return self.validate_mapping(req)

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
        safe_name = f"{sanitize_slug(slug)}-{hashlib.sha256(external_article_id.encode('utf-8')).hexdigest()[:8]}-{Path(filename).name}"
        (Path(self.media_output_dir) / safe_name).write_bytes(raw_bytes)
        if self.media_public_prefix.startswith("/api/growaimaster/v1/media") or self.media_public_prefix.startswith("/api/growwithai/v1/media"):
            return f"{self.site_url}{self.media_public_prefix}/{safe_name}"
        return f"{self.site_url}{self.media_public_prefix}/{safe_name}"

    def _resolve_fk_locked(
        self,
        *,
        target_table: str,
        match_field: str,
        match_value: Any,
        extra: Dict[str, Any],
        models: List[Dict[str, Any]],
        allow_create: bool,
    ) -> Any:
        tm = next((m for m in models if m["tableName"] == target_table), None)
        pk_col = next((f["name"] for f in (tm or {}).get("fields", []) if f.get("isPrimaryKey")), "id")
        existing = self._conn.execute(
            f"SELECT {_q_sqlite(pk_col)} AS pk FROM {_q_sqlite(target_table)} WHERE {_q_sqlite(match_field)} = ? LIMIT 1",
            (match_value,),
        ).fetchone()
        if existing:
            return existing["pk"]
        if not allow_create:
            raise ValueError(f"Referenced record '{match_value}' not found in {target_table}")
        row = {match_field: match_value, **extra}
        if tm:
            for f in tm["fields"]:
                if f.get("isPrimaryKey") or f.get("nullable", True) or f.get("hasDefault", False) or f["name"] in row:
                    continue
                if f["name"] == "slug":
                    row[f["name"]] = sanitize_slug(str(match_value))
                elif f["name"] in ("name", "full_name"):
                    row[f["name"]] = str(match_value)
                elif f["name"] == "email":
                    row[f["name"]] = f"{sanitize_slug(str(match_value))}@editorial.local"
                elif f["name"].lower() in ("created_at", "updated_at"):
                    row[f["name"]] = datetime.now(timezone.utc).isoformat()
        cols = list(row.keys())
        cur = self._conn.execute(
            f"INSERT INTO {_q_sqlite(target_table)} ({', '.join(_q_sqlite(c) for c in cols)}) VALUES ({', '.join('?' for _ in cols)})",
            tuple(row[c] for c in cols),
        )
        return row.get(pk_col, cur.lastrowid)

    def create_article(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        ext_id = str(payload["externalArticleId"])
        existing = self.find_article_by_external_id(ext_id)
        if existing:
            return existing
        discovered = self.discover_schema()
        raw_override = payload.get("nativeMapping")
        mapping = (
            raw_override
            if isinstance(raw_override, dict) and raw_override.get("targetTable")
            else (self._active_mapping or discovered.get("suggestedMapping"))
        )
        if not mapping:
            raise ValueError("No target blog table mapped.")
        model = next((m for m in discovered["candidateModels"] if m["tableName"] == mapping["targetTable"]), None)
        if not model:
            raise ValueError(f"Target table '{mapping['targetTable']}' not found.")

        validation = build_and_validate_native_payload(
            model=model,
            all_models=discovered["candidateModels"],
            mapping=mapping.get("fields") or {},
            relationship_mapping=mapping.get("relationshipMapping"),
            status_translations=mapping.get("statusTranslations"),
            default_values=mapping.get("defaultValues"),
            expected_schema_hash=mapping.get("schemaVersionHash"),
            sample_article={
                **payload,
                "contentHtml": payload.get("sanitizedHtml") or payload.get("contentHtml"),
                "featuredImageUrl": payload.get("storedFeaturedImageUrl") or (payload.get("featuredImage") or {}).get("url"),
                "categoryName": (payload.get("categories") or ["Guides"])[0] if isinstance(payload.get("categories"), list) and payload.get("categories") else "Guides",
            },
        )
        if not validation["valid"]:
            raise ValueError(" ".join(validation["errors"]))

        row = dict(validation["dryRunRecord"])
        rels = mapping.get("relationshipMapping") or {}
        slug_col = None
        for k in ("slug",):
            e = (mapping.get("fields") or {}).get(k)
            if e:
                slug_col = e if isinstance(e, str) else e.get("targetField")

        pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
        pk_def = next((f for f in model["fields"] if f["name"] == pk_col), None)
        if pk_def and pk_def.get("dataType") in ("uuid", "string") and not pk_def.get("hasDefault") and pk_col not in row:
            row[pk_col] = str(uuid.uuid4())

        with self._lock:
            if isinstance(rels.get("author"), dict) and rels["author"].get("strategy") == "lookup_or_create" and rels["author"].get("foreignKeyField") and rels["author"].get("targetTable"):
                mf = rels["author"].get("matchField") or "name"
                mv = rels["author"].get("defaultAuthorEmail") or "editorial@growaimaster.com" if mf == "email" else (rels["author"].get("defaultAuthorName") or payload.get("authorName") or "GrowAImaster Editorial")
                row[rels["author"]["foreignKeyField"]] = self._resolve_fk_locked(
                    target_table=rels["author"]["targetTable"],
                    match_field=mf,
                    match_value=mv,
                    extra={},
                    models=discovered["candidateModels"],
                    allow_create=True,
                )
            if isinstance(rels.get("category"), dict) and rels["category"].get("strategy") == "lookup_or_create" and rels["category"].get("foreignKeyField") and rels["category"].get("targetTable"):
                cat_name = rels["category"].get("defaultCategoryName") or ((payload.get("categories") or ["Guides"])[0] if payload.get("categories") else "Guides")
                mf = rels["category"].get("matchField") or "slug"
                row[rels["category"]["foreignKeyField"]] = self._resolve_fk_locked(
                    target_table=rels["category"]["targetTable"],
                    match_field=mf,
                    match_value=sanitize_slug(cat_name) if mf == "slug" else cat_name,
                    extra={"name": cat_name, "slug": sanitize_slug(cat_name)},
                    models=discovered["candidateModels"],
                    allow_create=rels["category"].get("allowCreate", True),
                )

            final_slug = sanitize_slug(str(payload.get("slug") or payload["title"]))
            if slug_col and row.get(slug_col):
                base_slug = sanitize_slug(str(row[slug_col]))
                cand = base_slug
                for idx in range(2, 16):
                    hit = self._conn.execute(f"SELECT 1 FROM {_q_sqlite(model['tableName'])} WHERE {_q_sqlite(slug_col)} = ? LIMIT 1", (cand,)).fetchone()
                    if not hit:
                        break
                    cand = f"{base_slug}-{idx}"
                final_slug = cand
                row[slug_col] = final_slug

            cols = list(row.keys())
            vals = [1 if row[c] is True else (0 if row[c] is False else (json.dumps(row[c]) if isinstance(row[c], (dict, list)) else row[c])) for c in cols]
            cur = self._conn.execute(
                f"INSERT INTO {_q_sqlite(model['tableName'])} ({', '.join(_q_sqlite(c) for c in cols)}) VALUES ({', '.join('?' for _ in cols)})",
                tuple(vals),
            )
            native_id = str(row.get(pk_col) or cur.lastrowid)

            t_rel = rels.get("tags")
            if isinstance(t_rel, dict) and t_rel.get("strategy") == "many_to_many" and t_rel.get("joinTable") and t_rel.get("targetTable") and isinstance(payload.get("tags"), list):
                for t_val in payload["tags"][:15]:
                    t_slug = sanitize_slug(str(t_val))
                    tag_id = self._resolve_fk_locked(
                        target_table=t_rel["targetTable"],
                        match_field=t_rel.get("tagSlugField", "slug"),
                        match_value=t_slug,
                        extra={t_rel.get("tagNameField", "name"): str(t_val), t_rel.get("tagSlugField", "slug"): t_slug},
                        models=discovered["candidateModels"],
                        allow_create=True,
                    )
                    self._conn.execute(
                        f"INSERT OR IGNORE INTO {_q_sqlite(t_rel['joinTable'])} ({_q_sqlite(t_rel['localKey'])}, {_q_sqlite(t_rel['foreignKey'])}) VALUES (?, ?)",
                        (native_id, tag_id),
                    )

            self._conn.execute(
                """
                INSERT INTO gwa_native_article_links (external_article_id, target_table, native_record_id, slug, mapping_version_hash, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(external_article_id) DO UPDATE SET
                  target_table=excluded.target_table, native_record_id=excluded.native_record_id,
                  slug=excluded.slug, mapping_version_hash=excluded.mapping_version_hash, updated_at=excluded.updated_at
                """,
                (ext_id, model["tableName"], native_id, final_slug, validation["schemaVersionHash"], datetime.now(timezone.utc).isoformat()),
            )
            self._conn.commit()
            self._active_mapping = mapping
        return self.find_article_by_external_id(ext_id) or {
            "externalArticleId": ext_id,
            "customerArticleId": native_id,
            "slug": final_slug,
            "status": str(payload.get("status") or "draft"),
            "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, final_slug),
            "featuredImageUrl": payload.get("storedFeaturedImageUrl"),
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }

    def find_article_by_external_id(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        models = self._introspect_models()
        with self._lock:
            link = self._conn.execute(
                "SELECT target_table, native_record_id, slug FROM gwa_native_article_links WHERE external_article_id = ?",
                (external_article_id,),
            ).fetchone()
            if not link:
                return None
            model = next((m for m in models if m["tableName"] == link["target_table"]), None)
            if not model:
                return None
            pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
            row = self._conn.execute(
                f"SELECT * FROM {_q_sqlite(model['tableName'])} WHERE CAST({_q_sqlite(pk_col)} AS TEXT) = ? LIMIT 1",
                (link["native_record_id"],),
            ).fetchone()
            if not row:
                return None
            mapping = self._active_mapping or suggest_field_mapping(model, models)
            f_map = mapping.get("fields") or {}

            def get_col(ck: str) -> Any:
                e = f_map.get(ck)
                tf = e if isinstance(e, str) else (e.get("targetField") if isinstance(e, dict) else None)
                return row[tf] if tf and tf in row.keys() else None

            slug = str(get_col("slug") or link["slug"])
            status = _reverse_status(get_col("status"), mapping.get("statusTranslations"))
            return {
                "externalArticleId": external_article_id,
                "customerArticleId": str(link["native_record_id"]),
                "slug": slug,
                "title": str(get_col("title") or ""),
                "status": status,
                "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, slug),
                "featuredImageUrl": get_col("featuredImageUrl"),
                "updatedAt": str(get_col("updatedAt") or datetime.now(timezone.utc).isoformat()),
            }

    def update_article(self, external_article_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        discovered = self.discover_schema()
        with self._lock:
            link = self._conn.execute(
                "SELECT target_table, native_record_id FROM gwa_native_article_links WHERE external_article_id = ?",
                (external_article_id,),
            ).fetchone()
            if not link:
                return None
            model = next((m for m in discovered["candidateModels"] if m["tableName"] == link["target_table"]), None)
            if not model:
                return None
            mapping = self._active_mapping or suggest_field_mapping(model, discovered["candidateModels"])
            f_map = mapping.get("fields") or {}
            col_names = {f["name"] for f in model["fields"]}
            updates: Dict[str, Any] = {}
            for ck, p_val in [
                ("title", patch.get("title")),
                ("slug", sanitize_slug(str(patch["slug"])) if patch.get("slug") else None),
                ("excerpt", patch.get("excerpt")),
                ("contentHtml", patch.get("sanitizedHtml") or patch.get("contentHtml")),
                ("contentMarkdown", patch.get("contentMarkdown")),
                ("seoTitle", patch.get("seoTitle")),
                ("seoDescription", patch.get("seoDescription")),
                ("featuredImageUrl", patch.get("storedFeaturedImageUrl") or (patch.get("featuredImage") or {}).get("url") if isinstance(patch.get("featuredImage"), dict) else patch.get("storedFeaturedImageUrl")),
            ]:
                if p_val is None:
                    continue
                e = f_map.get(ck)
                tf = e if isinstance(e, str) else (e.get("targetField") if isinstance(e, dict) else None)
                if tf and tf in col_names:
                    updates[tf] = p_val
            if patch.get("status"):
                st_trans = mapping.get("statusTranslations") or {}
                sv = st_trans.get(patch["status"], patch["status"])
                e = f_map.get("status")
                tf = e if isinstance(e, str) else (e.get("targetField") if isinstance(e, dict) else None)
                if tf and tf in col_names:
                    updates[tf] = 1 if sv is True else (0 if sv is False else sv)
            if updates:
                pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
                sets = ", ".join(f"{_q_sqlite(c)} = ?" for c in updates)
                self._conn.execute(
                    f"UPDATE {_q_sqlite(model['tableName'])} SET {sets} WHERE CAST({_q_sqlite(pk_col)} AS TEXT) = ?",
                    (*updates.values(), link["native_record_id"]),
                )
                self._conn.commit()
        return self.find_article_by_external_id(external_article_id)

    def delete_article(self, external_article_id: str) -> bool:
        models = self._introspect_models()
        with self._lock:
            link = self._conn.execute(
                "SELECT target_table, native_record_id FROM gwa_native_article_links WHERE external_article_id = ?",
                (external_article_id,),
            ).fetchone()
            if not link:
                return False
            model = next((m for m in models if m["tableName"] == link["target_table"]), None)
            if model:
                pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
                self._conn.execute(
                    f"DELETE FROM {_q_sqlite(model['tableName'])} WHERE CAST({_q_sqlite(pk_col)} AS TEXT) = ?",
                    (link["native_record_id"],),
                )
            self._conn.execute("DELETE FROM gwa_native_article_links WHERE external_article_id = ?", (external_article_id,))
            self._conn.commit()
            return True


class SqlAlchemyNativeBlogAdapter:
    """SQLAlchemy Engine adapter (PostgreSQL, MySQL, MariaDB, SQLite) using `sqlalchemy.inspect`."""

    is_ephemeral = False
    storage_mode = "native"
    orm_adapter = "sqlalchemy"

    def __init__(self, engine: Any, site_url: str, blog_base_path: str = "/blog", active_mapping: Optional[Dict[str, Any]] = None) -> None:
        self.engine = engine
        self.site_url = site_url.rstrip("/")
        self.blog_base_path = "/" + blog_base_path.strip("/")
        self._active_mapping = active_mapping
        dname = str(getattr(engine.dialect, "name", "unknown")).lower()
        self.database_type = "postgresql" if "postgres" in dname else ("mysql" if "mysql" in dname else ("sqlite" if "sqlite" in dname else "custom_orm"))

    def health_check(self) -> bool:
        from sqlalchemy import text
        with self.engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            return True

    def capabilities(self) -> Dict[str, Any]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "deleteArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": False,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "schemaDiscovery": True,
            "nativeMapping": True,
        }

    def discover_schema(self) -> Dict[str, Any]:
        from sqlalchemy import inspect as sa_inspect
        insp = sa_inspect(self.engine)
        models: List[Dict[str, Any]] = []
        for table_name in insp.get_table_names():
            pk_cols = set((insp.get_pk_constraint(table_name) or {}).get("constrained_columns") or [])
            fk_by_col: Dict[str, Dict[str, str]] = {}
            rels: List[Dict[str, Any]] = []
            for fk in insp.get_foreign_keys(table_name):
                for lc, rc in zip(fk.get("constrained_columns") or [], fk.get("referred_columns") or ["id"]):
                    fk_by_col[lc] = {"targetTable": fk["referred_table"], "targetColumn": rc, "relationType": "many_to_one"}
                    rels.append({"name": fk["referred_table"], "relationType": "belongsTo", "localField": lc, "targetModel": fk["referred_table"], "targetTable": fk["referred_table"], "foreignKeyColumn": lc})
            fields: List[Dict[str, Any]] = []
            for col in insp.get_columns(table_name):
                raw_t = str(col.get("type", "TEXT"))
                fields.append({
                    "name": col["name"],
                    "dbColumn": col["name"],
                    "dataType": _map_sql_type(raw_t),
                    "rawType": raw_t,
                    "nullable": bool(col.get("nullable", True)) and col["name"] not in pk_cols,
                    "hasDefault": col.get("default") is not None or bool(col.get("autoincrement")),
                    "isPrimaryKey": col["name"] in pk_cols,
                    "foreignKey": fk_by_col.get(col["name"]),
                })
            models.append({"name": table_name, "tableName": table_name, "confidenceScore": 0, "matchedSignals": ["sqlalchemy_inspect"], "fields": fields, "relationships": rels})
        ranked = score_and_rank_blog_models(models)
        top = next((m for m in ranked if m["confidenceScore"] >= 25), ranked[0] if ranked else None)
        sugg = suggest_field_mapping(top, ranked) if top else None
        return {
            "ok": True,
            "storageMode": "native",
            "databaseType": self.database_type,
            "ormAdapter": "sqlalchemy",
            "schemaVersionHash": compute_schema_version_hash(ranked),
            "candidateModels": ranked,
            "recommendedModel": top["tableName"] if top else None,
            "suggestedMapping": sugg,
            "suggestedRelationships": sugg["relationshipMapping"] if sugg else {},
            "suggestedStatusTranslations": sugg["statusTranslations"] if sugg else {},
            "discoveredAt": datetime.now(timezone.utc).isoformat(),
        }

    def validate_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        disc = self.discover_schema()
        target = next((m for m in disc["candidateModels"] if m["tableName"] == req.get("targetModel")), None)
        if not target:
            return {"ok": False, "valid": False, "targetModel": str(req.get("targetModel") or ""), "schemaVersionHash": disc["schemaVersionHash"], "driftDetected": True, "requiredMissing": [], "typeMismatches": [], "fkIssues": [], "errors": ["Model not found"], "warnings": []}
        return build_and_validate_native_payload(
            model=target,
            all_models=disc["candidateModels"],
            mapping=req.get("mapping") or {},
            relationship_mapping=req.get("relationshipMapping"),
            status_translations=req.get("statusTranslations"),
            default_values=req.get("defaultValues"),
            expected_schema_hash=req.get("schemaVersionHash"),
            sample_article=req.get("sampleArticle"),
        )

    def preview_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        return self.validate_mapping(req)

    def _ensure_meta_tables(self) -> None:
        from sqlalchemy import text
        with self.engine.begin() as conn:
            conn.execute(text("CREATE TABLE IF NOT EXISTS gwa_native_article_links (external_article_id VARCHAR(191) PRIMARY KEY, target_table VARCHAR(191) NOT NULL, native_record_id VARCHAR(191) NOT NULL, slug VARCHAR(255) NOT NULL, mapping_version_hash VARCHAR(128), updated_at VARCHAR(64) NOT NULL)"))
            conn.execute(text("CREATE TABLE IF NOT EXISTS gwa_nonces (site_id VARCHAR(120) NOT NULL, nonce VARCHAR(160) NOT NULL, expires_at BIGINT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (site_id, nonce))"))

    def reserve_nonce(self, site_id: str, nonce: str, timestamp_sec: int, ttl_seconds: int = 600, now_sec: Optional[int] = None) -> bool:
        import time
        from sqlalchemy import text
        self._ensure_meta_tables()
        now_i = now_sec if now_sec is not None else int(time.time())
        exp = timestamp_sec + ttl_seconds
        with self.engine.begin() as conn:
            conn.execute(text("DELETE FROM gwa_nonces WHERE expires_at <= :now_i"), {"now_i": now_i})
            existing = conn.execute(text("SELECT 1 FROM gwa_nonces WHERE site_id = :sid AND nonce = :n"), {"sid": site_id, "n": nonce}).first()
            if existing:
                return False
            conn.execute(text("INSERT INTO gwa_nonces (site_id, nonce, expires_at, created_at) VALUES (:sid, :n, :exp, :now_i)"), {"sid": site_id, "n": nonce, "exp": exp, "now_i": now_i})
            return True

    def create_article(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        from sqlalchemy import MetaData, Table, insert, select, text
        self._ensure_meta_tables()
        ext_id = str(payload["externalArticleId"])
        existing = self.find_article_by_external_id(ext_id)
        if existing:
            return existing
        disc = self.discover_schema()
        mapping = payload.get("nativeMapping") or self._active_mapping or disc.get("suggestedMapping")
        if not mapping:
            raise ValueError("No blog table mapped.")
        model = next((m for m in disc["candidateModels"] if m["tableName"] == mapping["targetTable"]), None)
        if not model:
            raise ValueError(f"Target table '{mapping['targetTable']}' not found.")
        val = build_and_validate_native_payload(
            model=model,
            all_models=disc["candidateModels"],
            mapping=mapping.get("fields") or {},
            relationship_mapping=mapping.get("relationshipMapping"),
            status_translations=mapping.get("statusTranslations"),
            default_values=mapping.get("defaultValues"),
            expected_schema_hash=mapping.get("schemaVersionHash"),
            sample_article=payload,
        )
        if not val["valid"]:
            raise ValueError(" ".join(val["errors"]))
        row = dict(val["dryRunRecord"])
        meta = MetaData()
        tbl = Table(model["tableName"], meta, autoload_with=self.engine)
        pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
        slug_e = (mapping.get("fields") or {}).get("slug")
        slug_col = slug_e if isinstance(slug_e, str) else (slug_e.get("targetField") if isinstance(slug_e, dict) else None)
        final_slug = sanitize_slug(str(payload.get("slug") or payload["title"]))
        with self.engine.begin() as conn:
            if slug_col and slug_col in row:
                base_slug = sanitize_slug(str(row[slug_col]))
                cand = base_slug
                for idx in range(2, 16):
                    hit = conn.execute(select(tbl).where(tbl.c[slug_col] == cand).limit(1)).first()
                    if not hit:
                        break
                    cand = f"{base_slug}-{idx}"
                final_slug = cand
                row[slug_col] = final_slug
            res = conn.execute(insert(tbl).values(**row))
            pk_val = res.inserted_primary_key[0] if res.inserted_primary_key else row.get(pk_col, str(uuid.uuid4()))
            native_id = str(pk_val)
            conn.execute(
                text("INSERT INTO gwa_native_article_links (external_article_id, target_table, native_record_id, slug, mapping_version_hash, updated_at) VALUES (:eid, :tt, :nid, :sl, :hv, :ua)"),
                {"eid": ext_id, "tt": model["tableName"], "nid": native_id, "sl": final_slug, "hv": val["schemaVersionHash"], "ua": datetime.now(timezone.utc).isoformat()},
            )
            self._active_mapping = mapping
        return self.find_article_by_external_id(ext_id) or {"externalArticleId": ext_id, "customerArticleId": native_id, "slug": final_slug, "status": str(payload.get("status") or "draft"), "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, final_slug), "featuredImageUrl": payload.get("storedFeaturedImageUrl"), "updatedAt": datetime.now(timezone.utc).isoformat()}

    def find_article_by_external_id(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        from sqlalchemy import MetaData, Table, select, text
        self._ensure_meta_tables()
        with self.engine.connect() as conn:
            link = conn.execute(text("SELECT target_table, native_record_id, slug FROM gwa_native_article_links WHERE external_article_id = :eid"), {"eid": external_article_id}).mappings().first()
            if not link:
                return None
            disc = self.discover_schema()
            model = next((m for m in disc["candidateModels"] if m["tableName"] == link["target_table"]), None)
            if not model:
                return None
            tbl = Table(model["tableName"], MetaData(), autoload_with=self.engine)
            pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
            row = conn.execute(select(tbl).where(tbl.c[pk_col] == link["native_record_id"]).limit(1)).mappings().first()
            if not row:
                return None
            mapping = self._active_mapping or suggest_field_mapping(model, disc["candidateModels"])
            f_map = mapping.get("fields") or {}
            st_e = f_map.get("status")
            st_col = st_e if isinstance(st_e, str) else (st_e.get("targetField") if isinstance(st_e, dict) else None)
            return {
                "externalArticleId": external_article_id,
                "customerArticleId": str(link["native_record_id"]),
                "slug": str(link["slug"]),
                "status": _reverse_status(row.get(st_col) if st_col else "draft", mapping.get("statusTranslations")),
                "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, str(link["slug"])),
                "featuredImageUrl": None,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            }

    def update_article(self, external_article_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        from sqlalchemy import MetaData, Table, text, update
        disc = self.discover_schema()
        with self.engine.begin() as conn:
            link = conn.execute(text("SELECT target_table, native_record_id FROM gwa_native_article_links WHERE external_article_id = :eid"), {"eid": external_article_id}).mappings().first()
            if not link:
                return None
            model = next((m for m in disc["candidateModels"] if m["tableName"] == link["target_table"]), None)
            if not model:
                return None
            mapping = self._active_mapping or suggest_field_mapping(model, disc["candidateModels"])
            f_map = mapping.get("fields") or {}
            tbl = Table(model["tableName"], MetaData(), autoload_with=self.engine)
            updates: Dict[str, Any] = {}
            for ck, p_val in [("title", patch.get("title")), ("contentHtml", patch.get("sanitizedHtml") or patch.get("contentHtml")), ("seoTitle", patch.get("seoTitle")), ("seoDescription", patch.get("seoDescription"))]:
                if p_val is None:
                    continue
                e = f_map.get(ck)
                tf = e if isinstance(e, str) else (e.get("targetField") if isinstance(e, dict) else None)
                if tf and tf in tbl.c:
                    updates[tf] = p_val
            if updates:
                pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
                conn.execute(update(tbl).where(tbl.c[pk_col] == link["native_record_id"]).values(**updates))
        return self.find_article_by_external_id(external_article_id)

    def delete_article(self, external_article_id: str) -> bool:
        from sqlalchemy import MetaData, Table, delete, text
        disc = self.discover_schema()
        with self.engine.begin() as conn:
            link = conn.execute(text("SELECT target_table, native_record_id FROM gwa_native_article_links WHERE external_article_id = :eid"), {"eid": external_article_id}).mappings().first()
            if not link:
                return False
            model = next((m for m in disc["candidateModels"] if m["tableName"] == link["target_table"]), None)
            if model:
                tbl = Table(model["tableName"], MetaData(), autoload_with=self.engine)
                pk_col = next((f["name"] for f in model["fields"] if f.get("isPrimaryKey")), "id")
                conn.execute(delete(tbl).where(tbl.c[pk_col] == link["native_record_id"]))
            conn.execute(text("DELETE FROM gwa_native_article_links WHERE external_article_id = :eid"), {"eid": external_article_id})
            return True


class MongoNativeBlogAdapter:
    """PyMongo-compatible native collection discovery, validation, and document publishing adapter."""

    is_ephemeral = False
    storage_mode = "native"
    database_type = "mongodb"
    orm_adapter = "pymongo"

    def __init__(self, db: Any, site_url: str, blog_base_path: str = "/blog", active_mapping: Optional[Dict[str, Any]] = None) -> None:
        self.db = db
        self.site_url = site_url.rstrip("/")
        self.blog_base_path = "/" + blog_base_path.strip("/")
        self._active_mapping = active_mapping

    def health_check(self) -> bool:
        self.db.list_collection_names()
        return True

    def capabilities(self) -> Dict[str, Any]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "deleteArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": False,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "schemaDiscovery": True,
            "nativeMapping": True,
        }

    def discover_schema(self) -> Dict[str, Any]:
        models: List[Dict[str, Any]] = []
        for cname in self.db.list_collection_names():
            if cname.startswith("system."):
                continue
            docs = list(self.db[cname].find().limit(10))
            fmap: Dict[str, Dict[str, Any]] = {
                "_id": {"name": "_id", "dbColumn": "_id", "dataType": "uuid", "nullable": False, "hasDefault": True, "isPrimaryKey": True}
            }
            for doc in docs:
                for k, v in doc.items():
                    if k == "_id" or k in fmap:
                        continue
                    dt = "array" if isinstance(v, list) else ("boolean" if isinstance(v, bool) else ("integer" if isinstance(v, int) else ("json" if isinstance(v, dict) else "string")))
                    fmap[k] = {"name": k, "dbColumn": k, "dataType": dt, "rawType": dt, "nullable": True, "hasDefault": False}
            models.append({"name": cname, "tableName": cname, "confidenceScore": 0, "matchedSignals": ["pymongo_sampling"], "fields": list(fmap.values()), "relationships": []})
        ranked = score_and_rank_blog_models(models)
        top = next((m for m in ranked if m["confidenceScore"] >= 25), ranked[0] if ranked else None)
        sugg = suggest_field_mapping(top, ranked) if top else None
        return {
            "ok": True,
            "storageMode": "native",
            "databaseType": "mongodb",
            "ormAdapter": "pymongo",
            "schemaVersionHash": compute_schema_version_hash(ranked),
            "candidateModels": ranked,
            "recommendedModel": top["tableName"] if top else None,
            "suggestedMapping": sugg,
            "suggestedRelationships": sugg["relationshipMapping"] if sugg else {},
            "suggestedStatusTranslations": sugg["statusTranslations"] if sugg else {},
            "discoveredAt": datetime.now(timezone.utc).isoformat(),
        }

    def validate_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        disc = self.discover_schema()
        target = next((m for m in disc["candidateModels"] if m["tableName"] == req.get("targetModel")), None)
        if not target:
            return {"ok": False, "valid": False, "targetModel": str(req.get("targetModel") or ""), "schemaVersionHash": disc["schemaVersionHash"], "driftDetected": True, "requiredMissing": [], "typeMismatches": [], "fkIssues": [], "errors": ["Collection not found"], "warnings": []}
        return build_and_validate_native_payload(
            model=target,
            all_models=disc["candidateModels"],
            mapping=req.get("mapping") or {},
            relationship_mapping=req.get("relationshipMapping"),
            status_translations=req.get("statusTranslations"),
            default_values=req.get("defaultValues"),
            expected_schema_hash=req.get("schemaVersionHash"),
            sample_article=req.get("sampleArticle"),
        )

    def preview_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        return self.validate_mapping(req)

    def reserve_nonce(self, site_id: str, nonce: str, timestamp_sec: int, ttl_seconds: int = 600, now_sec: Optional[int] = None) -> bool:
        import time
        now_i = now_sec if now_sec is not None else int(time.time())
        col = self.db["gwa_nonces"]
        col.delete_many({"expiresAt": {"$lte": now_i}})
        if col.find_one({"siteId": site_id, "nonce": nonce}):
            return False
        col.insert_one({"siteId": site_id, "nonce": nonce, "expiresAt": timestamp_sec + ttl_seconds, "createdAt": now_i})
        return True

    def create_article(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        ext_id = str(payload["externalArticleId"])
        existing = self.find_article_by_external_id(ext_id)
        if existing:
            return existing
        disc = self.discover_schema()
        mapping = payload.get("nativeMapping") or self._active_mapping or disc.get("suggestedMapping")
        if not mapping:
            raise ValueError("No target collection mapped.")
        model = next((m for m in disc["candidateModels"] if m["tableName"] == mapping["targetTable"]), None)
        if not model:
            raise ValueError(f"Collection '{mapping['targetTable']}' not found.")
        val = build_and_validate_native_payload(
            model=model,
            all_models=disc["candidateModels"],
            mapping=mapping.get("fields") or {},
            relationship_mapping=mapping.get("relationshipMapping"),
            status_translations=mapping.get("statusTranslations"),
            default_values=mapping.get("defaultValues"),
            expected_schema_hash=mapping.get("schemaVersionHash"),
            sample_article=payload,
        )
        if not val["valid"]:
            raise ValueError(" ".join(val["errors"]))
        doc: Dict[str, Any] = {}
        for k, v in (val["dryRunRecord"] or {}).items():
            parts = k.split(".")
            cur = doc
            for p in parts[:-1]:
                cur = cur.setdefault(p, {})
            cur[parts[-1]] = v
        slug_e = (mapping.get("fields") or {}).get("slug")
        slug_col = (slug_e if isinstance(slug_e, str) else slug_e.get("targetField")) if slug_e else "slug"
        base_slug = sanitize_slug(str(payload.get("slug") or payload["title"]))
        final_slug = base_slug
        for idx in range(2, 16):
            if not self.db[model["tableName"]].find_one({slug_col: final_slug}):
                break
            final_slug = f"{base_slug}-{idx}"
        doc[slug_col] = final_slug
        ins = self.db[model["tableName"]].insert_one(doc)
        native_id = str(ins.inserted_id)
        self.db["gwa_native_article_links"].update_one(
            {"externalArticleId": ext_id},
            {"$set": {"externalArticleId": ext_id, "targetTable": model["tableName"], "nativeRecordId": native_id, "slug": final_slug, "updatedAt": datetime.now(timezone.utc).isoformat()}},
            upsert=True,
        )
        self._active_mapping = mapping
        return {
            "externalArticleId": ext_id,
            "customerArticleId": native_id,
            "slug": final_slug,
            "status": str(payload.get("status") or "draft"),
            "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, final_slug),
            "featuredImageUrl": payload.get("storedFeaturedImageUrl"),
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }

    def find_article_by_external_id(self, external_article_id: str) -> Optional[Dict[str, Any]]:
        link = self.db["gwa_native_article_links"].find_one({"externalArticleId": external_article_id})
        if not link:
            return None
        return {
            "externalArticleId": external_article_id,
            "customerArticleId": str(link["nativeRecordId"]),
            "slug": str(link["slug"]),
            "status": "published",
            "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, str(link["slug"])),
            "featuredImageUrl": None,
            "updatedAt": str(link.get("updatedAt") or datetime.now(timezone.utc).isoformat()),
        }

    def update_article(self, external_article_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        link = self.db["gwa_native_article_links"].find_one({"externalArticleId": external_article_id})
        if not link:
            return None
        f_map = (self._active_mapping or {}).get("fields") or {}
        updates: Dict[str, Any] = {}
        for ck, pv in [("title", patch.get("title")), ("contentHtml", patch.get("sanitizedHtml") or patch.get("contentHtml")), ("status", patch.get("status"))]:
            if pv is None:
                continue
            e = f_map.get(ck)
            tf = e if isinstance(e, str) else (e.get("targetField") if isinstance(e, dict) else ck)
            updates[tf] = pv
        if updates:
            self.db[str(link["targetTable"])].update_one({"slug": link["slug"]}, {"$set": updates})
        return self.find_article_by_external_id(external_article_id)

    def delete_article(self, external_article_id: str) -> bool:
        link = self.db["gwa_native_article_links"].find_one({"externalArticleId": external_article_id})
        if not link:
            return False
        self.db[str(link["targetTable"])].delete_one({"slug": link["slug"]})
        self.db["gwa_native_article_links"].delete_one({"externalArticleId": external_article_id})
        return True


class DjangoOrmNativeBlogAdapter:
    """Django ORM adapter using `django.apps` model metadata introspection & ORM persistence."""

    is_ephemeral = False
    storage_mode = "native"
    orm_adapter = "django_orm"

    def __init__(self, site_url: str, blog_base_path: str = "/blog", database_type: str = "postgresql", active_mapping: Optional[Dict[str, Any]] = None) -> None:
        self.site_url = site_url.rstrip("/")
        self.blog_base_path = "/" + blog_base_path.strip("/")
        self.database_type = database_type
        self._active_mapping = active_mapping

    def health_check(self) -> bool:
        from django.db import connection
        with connection.cursor() as cur:
            cur.execute("SELECT 1")
        return True

    def capabilities(self) -> Dict[str, Any]:
        return {
            "createArticle": True,
            "updateArticle": True,
            "deleteArticle": True,
            "drafts": True,
            "publish": True,
            "featuredImageUpload": False,
            "seoMetadata": True,
            "categories": True,
            "tags": True,
            "statusLookup": True,
            "schemaDiscovery": True,
            "nativeMapping": True,
        }

    def discover_schema(self) -> Dict[str, Any]:
        from django.apps import apps
        models: List[Dict[str, Any]] = []
        for model_cls in apps.get_models():
            meta = model_cls._meta
            fields: List[Dict[str, Any]] = []
            rels: List[Dict[str, Any]] = []
            for f in meta.get_fields():
                if getattr(f, "many_to_many", False):
                    rel_model = getattr(f, "related_model", None)
                    if rel_model:
                        rels.append({
                            "name": f.name,
                            "relationType": "belongsToMany",
                            "localField": f.name,
                            "targetModel": rel_model.__name__,
                            "targetTable": rel_model._meta.db_table,
                        })
                    continue
                if not hasattr(f, "attname"):
                    continue
                internal = f.get_internal_type()
                dt = "boolean" if "Boolean" in internal else ("integer" if "Integer" in internal or "Auto" in internal else ("datetime" if "Date" in internal else ("json" if "JSON" in internal else "string")))
                fk = None
                if getattr(f, "many_to_one", False) and getattr(f, "related_model", None):
                    rm = f.related_model
                    fk = {"targetTable": rm._meta.db_table, "targetColumn": rm._meta.pk.attname, "relationType": "many_to_one"}
                    rels.append({"name": f.name, "relationType": "belongsTo", "localField": f.attname, "targetModel": rm.__name__, "targetTable": rm._meta.db_table, "foreignKeyColumn": f.attname})
                choices = [str(c[0]) for c in (getattr(f, "choices", None) or [])]
                fields.append({
                    "name": f.attname,
                    "dbColumn": getattr(f, "column", f.attname),
                    "dataType": dt,
                    "rawType": internal,
                    "nullable": bool(getattr(f, "null", False)),
                    "hasDefault": getattr(f, "default", None) is not None or "Auto" in internal or bool(getattr(f, "auto_now", False)) or bool(getattr(f, "auto_now_add", False)),
                    "isPrimaryKey": bool(getattr(f, "primary_key", False)),
                    "enumValues": choices or None,
                    "foreignKey": fk,
                })
            models.append({"name": model_cls.__name__, "tableName": meta.db_table, "ormModelName": f"{meta.app_label}.{model_cls.__name__}", "confidenceScore": 0, "matchedSignals": ["django_orm"], "fields": fields, "relationships": rels})
        ranked = score_and_rank_blog_models(models)
        top = next((m for m in ranked if m["confidenceScore"] >= 25), ranked[0] if ranked else None)
        sugg = suggest_field_mapping(top, ranked) if top else None
        return {
            "ok": True,
            "storageMode": "native",
            "databaseType": self.database_type,
            "ormAdapter": "django_orm",
            "schemaVersionHash": compute_schema_version_hash(ranked),
            "candidateModels": ranked,
            "recommendedModel": top["tableName"] if top else None,
            "suggestedMapping": sugg,
            "suggestedRelationships": sugg["relationshipMapping"] if sugg else {},
            "suggestedStatusTranslations": sugg["statusTranslations"] if sugg else {},
            "discoveredAt": datetime.now(timezone.utc).isoformat(),
        }

    def validate_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        disc = self.discover_schema()
        target = next((m for m in disc["candidateModels"] if m["tableName"] == req.get("targetModel") or m["name"] == req.get("targetModel")), None)
        if not target:
            return {"ok": False, "valid": False, "targetModel": str(req.get("targetModel") or ""), "schemaVersionHash": disc["schemaVersionHash"], "driftDetected": True, "requiredMissing": [], "typeMismatches": [], "fkIssues": [], "errors": ["Django model not found"], "warnings": []}
        return build_and_validate_native_payload(
            model=target,
            all_models=disc["candidateModels"],
            mapping=req.get("mapping") or {},
            relationship_mapping=req.get("relationshipMapping"),
            status_translations=req.get("statusTranslations"),
            default_values=req.get("defaultValues"),
            expected_schema_hash=req.get("schemaVersionHash"),
            sample_article=req.get("sampleArticle"),
        )

    def create_article(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        from django.apps import apps
        from django.db import connection
        disc = self.discover_schema()
        mapping = payload.get("nativeMapping") or self._active_mapping or disc.get("suggestedMapping")
        if not mapping:
            raise ValueError("No Django blog model mapped.")
        model_meta = next((m for m in disc["candidateModels"] if m["tableName"] == mapping["targetTable"] or m["name"] == mapping["targetModel"]), None)
        if not model_meta:
            raise ValueError(f"Django model '{mapping['targetTable']}' not found.")
        val = build_and_validate_native_payload(
            model=model_meta,
            all_models=disc["candidateModels"],
            mapping=mapping.get("fields") or {},
            relationship_mapping=mapping.get("relationshipMapping"),
            status_translations=mapping.get("statusTranslations"),
            default_values=mapping.get("defaultValues"),
            expected_schema_hash=mapping.get("schemaVersionHash"),
            sample_article=payload,
        )
        if not val["valid"]:
            raise ValueError(" ".join(val["errors"]))
        django_cls = next((c for c in apps.get_models() if c._meta.db_table == model_meta["tableName"] or c.__name__ == model_meta["name"]), None)
        if django_cls is None:
            raise ValueError(f"Could not load Django ORM model for '{model_meta['tableName']}'.")
        obj = django_cls.objects.create(**(val["dryRunRecord"] or {}))
        native_id = str(obj.pk)
        final_slug = str(getattr(obj, "slug", None) or sanitize_slug(str(payload.get("slug") or payload["title"])))
        ext_id = str(payload["externalArticleId"])
        with connection.cursor() as cur:
            cur.execute("CREATE TABLE IF NOT EXISTS gwa_native_article_links (external_article_id VARCHAR(191) PRIMARY KEY, target_table VARCHAR(191) NOT NULL, native_record_id VARCHAR(191) NOT NULL, slug VARCHAR(255) NOT NULL, updated_at VARCHAR(64) NOT NULL)")
            cur.execute(
                "INSERT INTO gwa_native_article_links (external_article_id, target_table, native_record_id, slug, updated_at) VALUES (%s, %s, %s, %s, %s)",
                [ext_id, model_meta["tableName"], native_id, final_slug, datetime.now(timezone.utc).isoformat()],
            )
        return {
            "externalArticleId": ext_id,
            "customerArticleId": native_id,
            "slug": final_slug,
            "status": str(payload.get("status") or "draft"),
            "publishedUrl": _build_public_url(self.site_url, self.blog_base_path, final_slug),
            "featuredImageUrl": payload.get("storedFeaturedImageUrl"),
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }

    def preview_mapping(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        return self.validate_mapping(req)
