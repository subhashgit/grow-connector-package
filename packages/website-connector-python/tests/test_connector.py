from __future__ import annotations

import base64
import json
import tempfile
import unittest
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from growwithai_connector import (
    ConnectorCredentials,
    ConnectorMediaError,
    ConnectorRouter,
    SqliteConnectorStore,
    assert_safe_public_media_url,
    build_canonical_string,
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
        self.tmp_dir.cleanup()

    def test_shared_protocol_vectors_and_replay_guard(self) -> None:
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
        hdr1 = sign_request("POST", "/api/growwithai/v1/articles", self.creds.site_id, self.creds.key_id, self.creds.signing_secret, raw, "idem-py-99", timestamp_sec=self.fixed_now, nonce="nonce_py_1")
        st1, _h1, b1 = self.router.handle("POST", "/api/growwithai/v1/articles", hdr1, raw)
        self.assertEqual(st1, 201)
        self.assertTrue(b1["featuredImageUrl"].startswith("https://python-staging.example.com/uploads/gwa/"))

        saved = self.store.find_article_by_external_id("py-ext-99")
        self.assertIsNotNone(saved)
        self.assertNotIn("<script", saved["contentHtml"])
        self.assertNotIn("onclick", saved["contentHtml"])

        hdr2 = sign_request("POST", "/api/growwithai/v1/articles", self.creds.site_id, self.creds.key_id, self.creds.signing_secret, raw, "idem-py-99", timestamp_sec=self.fixed_now, nonce="nonce_py_2")
        st2, _h2, b2 = self.router.handle("POST", "/api/growwithai/v1/articles", hdr2, raw)
        self.assertIn(st2, (200, 201))
        self.assertTrue(b2["deduplicated"])
        self.assertEqual(b2["customerArticleId"], b1["customerArticleId"])

    def test_ssrf_blocks_metadata_ip(self) -> None:
        with self.assertRaises(ConnectorMediaError):
            assert_safe_public_media_url("http://169.254.169.254/latest/meta-data")


if __name__ == "__main__":
    unittest.main()
