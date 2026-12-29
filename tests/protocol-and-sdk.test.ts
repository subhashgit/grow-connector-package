import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LEGACY_GWA_BASE_PATH,
  buildCanonicalSigningString,
  GWA_BASE_PATH,
  GWA_PROTOCOL_VERSION,
} from "@growaimaster/website-connector-protocol";
import {
  assertSafePublicMediaUrl,
  NodeSqliteConnectorStore,
  sanitizeArticleHtml,
  signGwaRequest,
  verifyGwaRequest,
} from "@growaimaster/website-connector-core";
import { createNodeHttpHandler } from "@growaimaster/website-connector";
import { runProtocolConformanceSuite } from "@growaimaster/website-connector-testing";

const vectorsPath = path.resolve(
  __dirname,
  "../packages/website-connector-protocol/vectors/protocol-v1-vectors.json"
);
const vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));

describe("GrowAImaster Universal Website Connector SDK Standalone Suite", () => {
  let tmpDir = "";

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwa-sdk-test-"));
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates all shared canonical Protocol v1 vectors and rejects invalid/replayed/expired signatures", async () => {
    const store = new NodeSqliteConnectorStore({
      dbPath: ":memory:",
      siteUrl: "https://sdk-test.example.com",
    });

    const creds = {
      siteId: vectors.credentials.siteId,
      keyId: vectors.credentials.keyId,
      signingSecret: vectors.credentials.signingSecret,
      secondaryKeyId: vectors.credentials.secondaryKeyId,
      secondarySigningSecret: vectors.credentials.secondarySigningSecret,
      revokedKeyIds: ["gwa_key_revoked_999"],
    };

    for (const vc of vectors.validCases) {
      const canonical = buildCanonicalSigningString({
        method: vc.method,
        path: vc.path,
        timestamp: vc.timestamp,
        nonce: vc.nonce,
        contentSha256: vc.contentSha256,
        idempotencyKey: vc.idempotencyKey,
      });
      expect(canonical).toBe(vc.canonicalString);

      const auth = await verifyGwaRequest({
        method: vc.method,
        path: vc.path,
        headers: {
          "x-gwa-site-id": vc.siteId,
          "x-gwa-key-id": vc.keyId,
          "x-gwa-timestamp": String(vc.timestamp),
          "x-gwa-nonce": vc.nonce,
          "x-gwa-content-sha256": vc.contentSha256,
          "x-gwa-signature": vc.expectedSignature,
          ...(vc.idempotencyKey ? { "idempotency-key": vc.idempotencyKey } : {}),
        },
        rawBody: vc.rawBody,
        protocol: "https",
        credentials: creds,
        nonceStore: store,
        requireHttps: true,
        nowSec: Number(vectors.fixedNowTimestamp),
      });
      expect(auth.siteId).toBe(creds.siteId);
    }

    // Replayed nonce must fail
    const first = vectors.validCases[0];
    await expect(
      verifyGwaRequest({
        method: first.method,
        path: first.path,
        headers: {
          "x-gwa-site-id": first.siteId,
          "x-gwa-key-id": first.keyId,
          "x-gwa-timestamp": String(first.timestamp),
          "x-gwa-nonce": first.nonce,
          "x-gwa-content-sha256": first.contentSha256,
          "x-gwa-signature": first.expectedSignature,
        },
        rawBody: first.rawBody,
        protocol: "https",
        credentials: creds,
        nonceStore: store,
        requireHttps: true,
        nowSec: Number(vectors.fixedNowTimestamp),
      })
    ).rejects.toThrow();

    // Invalid vector cases must fail
    for (const ic of vectors.invalidCases) {
      await expect(
        verifyGwaRequest({
          method: ic.method,
          path: ic.path,
          headers: {
            "x-gwa-site-id": ic.siteId,
            "x-gwa-key-id": ic.keyId,
            "x-gwa-timestamp": String(ic.timestamp),
            "x-gwa-nonce": `${ic.nonce}-${Math.random()}`,
            "x-gwa-content-sha256": ic.contentSha256,
            "x-gwa-signature": ic.signature,
            ...(ic.idempotencyKey ? { "idempotency-key": ic.idempotencyKey } : {}),
          },
          rawBody: ic.rawBody,
          protocol: "https",
          credentials: creds,
          nonceStore: store,
          requireHttps: true,
          nowSec: Number(vectors.fixedNowTimestamp),
        })
      ).rejects.toThrow();
    }

    store.close();
  });

  it("sanitizes unsafe HTML payloads and blocks SSRF media URLs", async () => {
    const cleaned = sanitizeArticleHtml(
      `<h2>Clean Title</h2><p onclick="alert(1)">Hello</p><script>steal()</script><a href="javascript:alert(2)">bad</a>`
    );
    expect(cleaned).toContain("<h2>Clean Title</h2>");
    expect(cleaned).not.toContain("<script>");
    expect(cleaned).not.toContain("onclick=");
    expect(cleaned).not.toContain("javascript:");

    await expect(assertSafePublicMediaUrl("http://127.0.0.1/internal.png")).rejects.toThrow();
    await expect(assertSafePublicMediaUrl("http://169.254.169.254/latest/meta-data")).rejects.toThrow();
    await expect(assertSafePublicMediaUrl("file:///etc/passwd")).rejects.toThrow();
  });

  it("passes live HTTP Protocol v1 Conformance Suite end-to-end with SQLite persistence", async () => {
    const dbPath = path.join(tmpDir, "conformance.db");
    const mediaDir = path.join(tmpDir, "uploads");
    const siteId = `gwa_site_${crypto.randomBytes(4).toString("hex")}`;
    const keyId = `gwa_key_${crypto.randomBytes(4).toString("hex")}`;
    const signingSecret = `secret_${crypto.randomBytes(16).toString("hex")}`;
    const secondaryKeyId = `gwa_key_prev_${crypto.randomBytes(4).toString("hex")}`;
    const secondarySigningSecret = `secret_prev_${crypto.randomBytes(12).toString("hex")}`;

    let port = 0;
    const store = new NodeSqliteConnectorStore({
      dbPath,
      siteUrl: "http://127.0.0.1",
      blogBasePath: "/blog",
      mediaOutputDir: mediaDir,
    });

    const nodeHandler = createNodeHttpHandler({
      credentials: {
        siteId,
        keyId,
        signingSecret,
        secondaryKeyId,
        secondarySigningSecret,
        secondaryExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      adapter: store,
      nonceStore: store,
      idempotencyStore: store,
      operationStore: store,
      framework: "nodejs",
      requireHttps: false,
      allowEphemeralNonceStore: false,
    });

    const srv = http.createServer(nodeHandler);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    port = (srv.address() as { port: number }).port;

    try {
      const report = await runProtocolConformanceSuite({
        baseUrl: `http://127.0.0.1:${port}${GWA_BASE_PATH}`,
        siteId,
        keyId,
        signingSecret,
        secondaryKeyId,
        secondarySigningSecret,
      });

      const failures = report.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail}`);
      expect(failures).toEqual([]);
      expect(report.passed).toBeGreaterThanOrEqual(14);
      expect(GWA_BASE_PATH).toBe("/api/growaimaster/v1");
      expect(LEGACY_GWA_BASE_PATH).toBe("/api/growwithai/v1");
      expect(GWA_PROTOCOL_VERSION).toBe("1.0");
      expect(signGwaRequest).toBeTypeOf("function");

      // Backward compatibility: legacy /api/growwithai/v1 path still works seamlessly
      const legacyReport = await runProtocolConformanceSuite({
        baseUrl: `http://127.0.0.1:${port}${LEGACY_GWA_BASE_PATH}`,
        siteId,
        keyId,
        signingSecret,
        secondaryKeyId,
        secondarySigningSecret,
      });
      expect(legacyReport.results.filter((r) => !r.ok)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      store.close();
    }
  });
});
