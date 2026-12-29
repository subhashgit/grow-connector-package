from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import growaimaster_connector
import growwithai_connector
from growaimaster_connector.auth import (
    ConnectorAuthError,
    ConnectorAuthenticator,
    redact_secret,
    sanitize_log_context,
)
from growaimaster_connector.client import GrowAImasterClient, GrowAImasterConfigError, GrowWithAiClient
from growaimaster_connector.health import doctor_report
from growaimaster_connector.protocol import ProtocolValidationError, validate_article_payload
from growaimaster_connector.publishing import ContentPublisher, validate_content_before_publish, verify_public_url
from growaimaster_connector.signer import ConnectorCredentials


class PythonModularApiTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp_dir.name) / "client.sqlite")
        self.client = GrowAImasterClient.from_env(
            env={
                "GROWAIMASTER_SITE_ID": "gwa_site_mod_1",
                "GROWAIMASTER_KEY_ID": "gwa_key_primary_1",
                "GROWAIMASTER_SIGNING_SECRET": "test_primary_secret_abcdef123456",
                "GROWAIMASTER_SECONDARY_KEY_ID": "gwa_key_secondary_2",
                "GROWAIMASTER_SECONDARY_SIGNING_SECRET": "test_secondary_secret_123456",
                "SITE_URL": "https://docs.example.com",
            },
            sqlite_path=self.db_path,
            require_https=False,
        )

    def tearDown(self) -> None:
        self.client.adapter.close()
        self.tmp_dir.cleanup()

    def test_imports_version_and_strict_config_error(self) -> None:
        self.assertEqual(growaimaster_connector.__version__, "1.0.0")
        self.assertIs(GrowWithAiClient, GrowAImasterClient)
        self.assertIs(growwithai_connector.GrowAImasterClient, GrowAImasterClient)
        with self.assertRaises(GrowAImasterConfigError):
            GrowAImasterClient.from_env(env={}, sqlite_path=self.db_path, strict=True)

    def test_auth_signing_key_rotation_replay_and_redaction(self) -> None:
        masked = redact_secret("test_secret_very_long_token")
        self.assertEqual(masked, "test_s...")
        ctx = sanitize_log_context({
            "signingSecret": "super_secret_value",
            "authorization": "Bearer abc",
            "keyId": "gwa_key_1234567890",
            "status": 200,
        })
        self.assertEqual(ctx["signingSecret"], "[REDACTED]")
        self.assertEqual(ctx["authorization"], "[REDACTED]")
        self.assertEqual(ctx["keyId"], "gwa_key_...")

        # Primary key signature + replay protection
        headers = self.client.sign_request("GET", "/api/growaimaster/v1/health", nonce="mod_nonce_0001")
        verified = self.client.verify_request("GET", "/api/growaimaster/v1/health", headers, b"", protocol="http")
        self.assertEqual(verified["keyId"], "gwa_key_primary_1")
        with self.assertRaises(ConnectorAuthError) as replay_ctx:
            self.client.verify_request("GET", "/api/growaimaster/v1/health", headers, b"", protocol="http")
        self.assertEqual(replay_ctx.exception.code, "NONCE_REPLAYED")

        # Secondary rotated key works seamlessly
        self.assertTrue(self.client.authenticator.is_secondary_key_active())
        sec_auth = ConnectorAuthenticator(
            ConnectorCredentials(
                site_id="gwa_site_mod_1",
                key_id="gwa_key_secondary_2",
                signing_secret="test_secondary_secret_123456",
            ),
            self.client.adapter,
            require_https=False,
        )
        sec_headers = sec_auth.sign("GET", "/api/growaimaster/v1/capabilities", nonce="mod_nonce_rot_0002")
        sec_ok = self.client.verify_request("GET", "/api/growaimaster/v1/capabilities", sec_headers, b"", protocol="http")
        self.assertEqual(sec_ok["keyId"], "gwa_key_secondary_2")

    def test_health_website_info_and_doctor_never_leak_secrets(self) -> None:
        st, health = self.client.health()
        self.assertEqual(st, 200)
        self.assertEqual(health["connectorVersion"], "1.0.0")
        info = self.client.website_info()
        self.assertEqual(info["siteUrl"], "https://docs.example.com")
        rep = doctor_report(
            env={
                "GROWWITHAI_SITE_ID": "gwa_site_legacy_123",
                "GROWWITHAI_KEY_ID": "gwa_key_legacy_123",
                "GROWWITHAI_SIGNING_SECRET": "test_super_secret_should_never_appear",
            }
        )
        self.assertTrue(rep["ok"])
        self.assertNotIn("test_super_secret_should_never_appear", repr(rep))

    def test_protocol_validation_publishing_and_soft_404_check(self) -> None:
        with self.assertRaises(ProtocolValidationError):
            validate_article_payload({"externalArticleId": "x"})

        bad = validate_content_before_publish({"externalArticleId": "a1", "title": "Only title"})
        self.assertFalse(bad.valid)

        published = self.client.publish_article({
            "externalArticleId": "mod-art-1",
            "title": "GrowAImaster Python Modular SDK",
            "contentHtml": "<h1>Hello</h1><p>Modular publish.</p><script>alert(1)</script>",
            "slug": "growaimaster-python-modular-sdk",
        })
        self.assertTrue(published["ok"])
        self.assertEqual(published["status"], "published")
        status_res = self.client.get_article_status("mod-art-1")
        self.assertIsNotNone(status_res)
        self.assertEqual(status_res["slug"], "growaimaster-python-modular-sdk")

        # Soft-404 check vs valid live page check
        soft_404_res = self.client.verify_public_url(
            "mod-art-1",
            custom_fetcher=lambda _u: (200, "<html><body><h1>Post Not Found</h1></body></html>"),
        )
        self.assertFalse(soft_404_res["ok"])
        self.assertTrue(soft_404_res["soft404"])

        ok_res = self.client.verify_public_url(
            "mod-art-1",
            custom_fetcher=lambda _u: (200, "<html><body><h1>GrowAImaster Python Modular SDK</h1></body></html>"),
        )
        self.assertTrue(ok_res["ok"])
        self.assertTrue(ok_res["titleMatched"])

        # Generic ContentPublisher & direct HTTP dispatch alias
        signed_legacy = self.client.sign_request("GET", "/api/growwithai/v1/health", nonce="mod_leg_0001")
        st_l, _, body_l = self.client.dispatch("GET", "/api/growwithai/v1/health", signed_legacy, b"", protocol="http")
        self.assertEqual(st_l, 200)
        self.assertEqual(body_l["connector"], "growaimaster-website-connector")

        # Soft check directly on verify_public_url helper
        pub_helper = ContentPublisher(self.client.adapter)
        updated = pub_helper.update_article("mod-art-1", {"title": "Updated Title"})
        self.assertEqual(updated["status"], "published")
        self.assertFalse(verify_public_url("https://example.com/missing", custom_fetcher=lambda _u: (404, "Not found"))["ok"])


if __name__ == "__main__":
    unittest.main()
