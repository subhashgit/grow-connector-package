from __future__ import annotations

import base64
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from growwithai_connector import (
    PROTOCOL_VERSION,
    SDK_VERSION,
    ConnectorCredentials,
    ConnectorMediaError,
    ConnectorRouter,
    SqliteConnectorStore,
    assert_safe_public_media_url,
    build_canonical_string,
    cli,
    close_default_stores,
    configure_connector,
    create_django_urlpatterns,
    create_fastapi_router,
    create_flask_blueprint,
    get_default_connector,
    get_published_article_by_slug,
    list_published_articles,
    register_growwithai,
    sign_request,
)

VECTORS_PATH = Path(__file__).resolve().parents[2] / "website-connector-protocol" / "vectors" / "protocol-v1-vectors.json"
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
)


class PythonConnectorTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.vectors = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.store = SqliteConnectorStore(
            db_path=str(Path(self.tmp_dir.name) / "connector.db"),
            site_url="https://python-staging.example.com",
            blog_base_path="/blog",
            media_output_dir=str(Path(self.tmp_dir.name) / "uploads"),
        )
        c = self.vectors["credentials"]
        self.creds = ConnectorCredentials(
            site_id=c["siteId"],
            key_id=c["keyId"],
            signing_secret=c["signingSecret"],
            secondary_key_id=c["secondaryKeyId"],
            secondary_signing_secret=c["secondarySigningSecret"],
            revoked_key_ids=["gwa_key_revoked_999"],
        )
        self.fixed_now = int(self.vectors["fixedNowTimestamp"])
        self.router = ConnectorRouter(
            credentials=self.creds,
            adapter=self.store,
            nonce_store=self.store,
            framework="python-test",
            require_https=False,
            now_sec_fn=lambda: self.fixed_now,
            custom_media_fetcher=lambda _u: (TINY_PNG, "image/png"),
        )

    def tearDown(self) -> None:
        configure_connector(None)
        close_default_stores()
        self.store.close()
        self.tmp_dir.cleanup()

    def test_sdk_versions_and_shared_protocol_vectors(self) -> None:
        self.assertEqual(SDK_VERSION, "1.1.0")
        self.assertEqual(PROTOCOL_VERSION, "1.0")
        for vc in self.vectors["validCases"]:
            canonical = build_canonical_string(
                vc["method"],
                vc["path"],
                vc["timestamp"],
                vc["nonce"],
                vc["contentSha256"],
                vc["idempotencyKey"],
            )
            self.assertEqual(canonical, vc["canonicalString"])
            secret = (
                self.creds.secondary_signing_secret
                if vc["keyId"] == self.creds.secondary_key_id
                else self.creds.signing_secret
            )
            assert secret is not None
            headers = sign_request(
                vc["method"],
                vc["path"],
                vc["siteId"],
                vc["keyId"],
                secret,
                vc["rawBody"],
                vc["idempotencyKey"],
                timestamp_sec=vc["timestamp"],
                nonce=vc["nonce"],
            )
            self.assertEqual(headers["X-GWA-Signature"], vc["expectedSignature"])
            status, _rh, body = self.router.handle(vc["method"], vc["path"], headers, vc["rawBody"])
            self.assertIn(status, (200, 201), f"Unexpected response: {body}")

        # Replaying consumed nonce -> 409
        vc0 = self.vectors["validCases"][0]
        replay_headers = {
            "X-GWA-Site-ID": vc0["siteId"],
            "X-GWA-Key-ID": vc0["keyId"],
            "X-GWA-Timestamp": str(vc0["timestamp"]),
            "X-GWA-Nonce": vc0["nonce"],
            "X-GWA-Content-SHA256": vc0["contentSha256"],
            "X-GWA-Signature": vc0["expectedSignature"],
        }
        status, _rh, _b = self.router.handle(vc0["method"], vc0["path"], replay_headers, vc0["rawBody"])
        self.assertEqual(status, 409)

    def test_credentials_missing_503_and_v1_1_methods(self) -> None:
        empty_router = ConnectorRouter(
            credentials=ConnectorCredentials(site_id="", key_id="", signing_secret=""),
            adapter=self.store,
            nonce_store=self.store,
            require_https=False,
        )
        st_unconf, _h, body_unconf = empty_router.handle("GET", "/api/growwithai/v1/health", {}, b"")
        self.assertEqual(st_unconf, 503)
        self.assertEqual(body_unconf["error"]["code"], "CREDENTIALS_NOT_CONFIGURED")
        self.assertEqual(body_unconf["connectorVersion"], "1.1.0")
        self.assertFalse(body_unconf["authenticationReady"])

        # Create -> PUT update -> DELETE lifecycle & safe media download/serving
        raw = json.dumps({
            "externalArticleId": "py-crud-1",
            "title": "Python CRUD Test",
            "slug": "python-crud-test",
            "contentHtml": "<p>Body</p>",
            "featuredImage": {"url": "https://cdn.example.com/hero.png", "altText": "Hero"},
            "status": "published",
        })
        hdr1 = sign_request(
            "POST",
            "/api/growwithai/v1/articles",
            self.creds.site_id,
            self.creds.key_id,
            self.creds.signing_secret,
            raw,
            "idem-py-crud-1",
            timestamp_sec=self.fixed_now,
            nonce="nonce_py_crud_1",
        )
        st1, _h1, b1 = self.router.handle("POST", "/api/growwithai/v1/articles", hdr1, raw)
        self.assertEqual(st1, 201)
        media_filename = Path(b1["featuredImageUrl"]).name

        # Serve image safely via GET /media/<filename> and reject traversal
        st_img, img_hdrs, img_bytes = self.router.handle_http(
            "GET", f"/api/growwithai/v1/media/{media_filename}", {}, b""
        )
        self.assertEqual(st_img, 200)
        self.assertEqual(img_hdrs["Content-Type"], "image/png")
        self.assertEqual(img_bytes, TINY_PNG)

        st_trav, _th, _tb = self.router.handle_http(
            "GET", "/api/growwithai/v1/media/..%2Fconnector.db", {}, b""
        )
        self.assertIn(st_trav, (401, 404))
        st_missing_img, _mh, _mb = self.router.handle_http(
            "GET", "/api/growwithai/v1/media/nonexistent.png", {}, b""
        )
        self.assertEqual(st_missing_img, 404)

        # PUT update
        put_raw = json.dumps({"title": "Python CRUD Updated", "status": "published"})
        hdr_put = sign_request(
            "PUT",
            "/api/growwithai/v1/articles/py-crud-1",
            self.creds.site_id,
            self.creds.key_id,
            self.creds.signing_secret,
            put_raw,
            timestamp_sec=self.fixed_now,
            nonce="nonce_py_crud_2",
        )
        st_put, _hp, bp = self.router.handle("PUT", "/api/growwithai/v1/articles/py-crud-1", hdr_put, put_raw)
        self.assertEqual(st_put, 200)
        self.assertEqual(self.store.find_article_by_external_id("py-crud-1")["title"], "Python CRUD Updated")

        # DELETE article
        hdr_del = sign_request(
            "DELETE",
            "/api/growwithai/v1/articles/py-crud-1",
            self.creds.site_id,
            self.creds.key_id,
            self.creds.signing_secret,
            b"",
            timestamp_sec=self.fixed_now,
            nonce="nonce_py_crud_3",
        )
        st_del, _hd, bd = self.router.handle("DELETE", "/api/growwithai/v1/articles/py-crud-1", hdr_del, b"")
        self.assertEqual(st_del, 200)
        self.assertTrue(bd["deleted"])
        self.assertIsNone(self.store.find_article_by_external_id("py-crud-1"))

    def test_invalid_vectors_and_xss_image_idempotency(self) -> None:
        for ic in self.vectors["invalidCases"]:
            c = ic["case"]
            hdrs = {
                "X-GWA-Site-ID": c["siteId"],
                "X-GWA-Key-ID": c["keyId"],
                "X-GWA-Timestamp": str(c["timestamp"]),
                "X-GWA-Nonce": c["nonce"],
                "X-GWA-Content-SHA256": c["contentSha256"],
                "X-GWA-Signature": c["expectedSignature"],
            }
            if c.get("idempotencyKey"):
                hdrs["Idempotency-Key"] = c["idempotencyKey"]
            status, _rh, _b = self.router.handle(c["method"], c["path"], hdrs, c["rawBody"])
            self.assertEqual(status, 401)

        raw = json.dumps({
            "externalArticleId": "py-ext-99",
            "title": "Python SDK Article",
            "slug": "python-sdk-article",
            "contentHtml": "<h2>Clean</h2><script>evil()</script><p onclick='bad()'>Safe</p>",
            "featuredImage": {"url": "https://cdn.example.com/hero.png", "altText": "Hero"},
            "categories": ["Engineering"],
            "tags": ["python"],
            "status": "published",
        })
        hdr1 = sign_request(
            "POST",
            "/api/growwithai/v1/articles",
            self.creds.site_id,
            self.creds.key_id,
            self.creds.signing_secret,
            raw,
            "idem-py-99",
            timestamp_sec=self.fixed_now,
            nonce="nonce_py_1",
        )
        st1, _h1, b1 = self.router.handle("POST", "/api/growwithai/v1/articles", hdr1, raw)
        self.assertEqual(st1, 201)
        self.assertTrue(b1["featuredImageUrl"].startswith("https://python-staging.example.com/uploads/gwa/"))

        saved = self.store.find_article_by_external_id("py-ext-99")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertNotIn("<script", saved["contentHtml"])
        self.assertNotIn("onclick", saved["contentHtml"])

        hdr2 = sign_request(
            "POST",
            "/api/growwithai/v1/articles",
            self.creds.site_id,
            self.creds.key_id,
            self.creds.signing_secret,
            raw,
            "idem-py-99",
            timestamp_sec=self.fixed_now,
            nonce="nonce_py_2",
        )
        st2, _h2, b2 = self.router.handle("POST", "/api/growwithai/v1/articles", hdr2, raw)
        self.assertIn(st2, (200, 201))
        self.assertTrue(b2["deduplicated"])
        self.assertEqual(b2["customerArticleId"], b1["customerArticleId"])

    def test_ssrf_blocks_metadata_ip(self) -> None:
        with self.assertRaises(ConnectorMediaError):
            assert_safe_public_media_url("http://169.254.169.254/latest/meta-data")

    def test_cli_doctor_never_exposes_secrets(self) -> None:
        secret = "dummy_secret_do_not_expose_this_value"
        env_patch = {
            "GROWWITHAI_SITE_ID": "gwa_site_cli",
            "GROWWITHAI_KEY_ID": "gwa_key_cli",
            "GROWWITHAI_SIGNING_SECRET": secret,
        }
        with mock.patch.dict(os.environ, env_patch, clear=False):
            import io
            from contextlib import redirect_stdout

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = cli.main(["doctor"])
            out = buf.getvalue()
            self.assertEqual(rc, 0)
            self.assertIn("CONFIGURED", out)
            self.assertNotIn(secret, out)

    @unittest.skipUnless(importlib.util.find_spec("fastapi") is not None, "FastAPI not installed")
    def test_fastapi_zero_boilerplate_registration(self) -> None:
        import asyncio
        from fastapi import FastAPI

        app = FastAPI()
        env_patch = {
            "GROWWITHAI_SITE_ID": self.creds.site_id,
            "GROWWITHAI_KEY_ID": self.creds.key_id,
            "GROWWITHAI_SIGNING_SECRET": self.creds.signing_secret,
            "GROWWITHAI_SQLITE_PATH": str(Path(self.tmp_dir.name) / "auto-fastapi.sqlite"),
            "GWA_REQUIRE_HTTPS": "false",
        }
        with mock.patch.dict(os.environ, env_patch, clear=False):
            register_growwithai(app)
            openapi_paths = set(app.openapi()["paths"].keys())
            self.assertIn("/api/growwithai/v1/health", openapi_paths)
            self.assertIn("/api/growwithai/v1/capabilities", openapi_paths)
            self.assertIn("/api/growwithai/v1/articles", openapi_paths)
            self.assertIn("/api/growwithai/v1/articles/{external_article_id}", openapi_paths)
            self.assertIn("/api/growwithai/v1/media/{filename}", openapi_paths)

            async def call_asgi(method: str, path: str, headers_dict: dict[str, str], body: bytes = b""):
                status_holder = [0]
                body_chunks: list[bytes] = []
                sent = False

                async def receive():
                    nonlocal sent
                    if not sent:
                        sent = True
                        return {"type": "http.request", "body": body, "more_body": False}
                    return {"type": "http.disconnect"}

                async def send(msg):
                    if msg["type"] == "http.response.start":
                        status_holder[0] = msg["status"]
                    elif msg["type"] == "http.response.body":
                        body_chunks.append(msg.get("body", b""))

                scope = {
                    "type": "http",
                    "asgi": {"version": "3.0"},
                    "http_version": "1.1",
                    "method": method,
                    "scheme": "http",
                    "path": path,
                    "raw_path": path.encode("ascii"),
                    "query_string": b"",
                    "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers_dict.items()],
                    "server": ("127.0.0.1", 8000),
                }
                await app(scope, receive, send)
                return status_holder[0], json.loads(b"".join(body_chunks).decode("utf-8"))

            st_unauth, _ = asyncio.run(call_asgi("GET", "/api/growwithai/v1/health", {"host": "127.0.0.1:8000"}))
            self.assertEqual(st_unauth, 401)

            hsig = sign_request(
                "GET",
                "/api/growwithai/v1/health",
                self.creds.site_id,
                self.creds.key_id,
                self.creds.signing_secret,
                nonce="fastapi_asgi_health_1",
            )
            hsig["host"] = "127.0.0.1:8000"
            st_ok, body_ok = asyncio.run(call_asgi("GET", "/api/growwithai/v1/health", hsig))
            self.assertEqual(st_ok, 200)
            self.assertEqual(body_ok["connectorVersion"], "1.1.0")
            self.assertEqual(body_ok["framework"], "fastapi")
            self.assertTrue(body_ok["authenticationReady"])

    @unittest.skipUnless(importlib.util.find_spec("flask") is not None, "Flask not installed")
    def test_flask_blueprint_e2e(self) -> None:
        from flask import Flask

        app = Flask(__name__)
        env_patch = {
            "GROWWITHAI_SITE_ID": self.creds.site_id,
            "GROWWITHAI_KEY_ID": self.creds.key_id,
            "GROWWITHAI_SIGNING_SECRET": self.creds.signing_secret,
            "GROWWITHAI_SQLITE_PATH": str(Path(self.tmp_dir.name) / "auto-flask.sqlite"),
            "GWA_REQUIRE_HTTPS": "false",
            "SITE_URL": "https://flask-site.example.com",
        }
        with mock.patch.dict(os.environ, env_patch, clear=False):
            register_growwithai(app)
            client = app.test_client()

            # Unsigned -> 401
            self.assertEqual(client.get("/api/growwithai/v1/health").status_code, 401)

            # Signed GET /health -> 200
            hsig = sign_request(
                "GET",
                "/api/growwithai/v1/health",
                self.creds.site_id,
                self.creds.key_id,
                self.creds.signing_secret,
                nonce="flask_nonce_health_1",
            )
            res = client.get("/api/growwithai/v1/health", headers=hsig)
            self.assertEqual(res.status_code, 200)
            payload = res.get_json()
            self.assertEqual(payload["connectorVersion"], "1.1.0")
            self.assertEqual(payload["framework"], "flask")
            self.assertTrue(payload["authenticationReady"])

            # Publish via Flask & read via convenience helpers
            art_raw = json.dumps({
                "externalArticleId": "flask-art-1",
                "title": "Flask One-Line Integration",
                "slug": "flask-one-line-integration",
                "contentHtml": "<p>Flask works out of the box</p>",
                "status": "published",
            })
            psig = sign_request(
                "POST",
                "/api/growwithai/v1/articles",
                self.creds.site_id,
                self.creds.key_id,
                self.creds.signing_secret,
                art_raw,
                "idem-flask-1",
                nonce="flask_nonce_post_1",
            )
            pres = client.post(
                "/api/growwithai/v1/articles",
                data=art_raw,
                content_type="application/json",
                headers=psig,
            )
            self.assertEqual(pres.status_code, 201)
            self.assertEqual(len(list_published_articles("https://flask-site.example.com")), 1)
            self.assertEqual(
                get_published_article_by_slug("flask-one-line-integration", "https://flask-site.example.com")["title"],
                "Flask One-Line Integration",
            )

    @unittest.skipUnless(importlib.util.find_spec("django") is not None, "Django not installed")
    def test_django_urlpatterns_zero_arg(self) -> None:
        patterns = create_django_urlpatterns()
        self.assertEqual(len(patterns), 1)


if __name__ == "__main__":
    unittest.main()
