import dns from "node:dns/promises";
import net from "node:net";
import { GWA_MAX_FEATURED_IMAGE_BYTES } from "@growaimaster/website-connector-protocol";

export class ConnectorMediaError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "ConnectorMediaError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (net.isIPv6(ip)) {
    if (ip === "::1" || ip === "::") return true;
    if (ip.startsWith("::ffff:")) {
      return isPrivateOrReservedIpv4(ip.slice("::ffff:".length));
    }
    const firstHextet = Number.parseInt(ip.split(":")[0] || "0", 16);
    // fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export async function assertSafePublicMediaUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConnectorMediaError("INVALID_MEDIA_URL", "Invalid featured image URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConnectorMediaError("UNSAFE_MEDIA_PROTOCOL", "Featured image URL must use HTTP or HTTPS.");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new ConnectorMediaError("SSRF_BLOCKED", "Local or internal image hostnames are blocked.");
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new ConnectorMediaError("SSRF_BLOCKED", "Private or metadata IP addresses are blocked for featured images.");
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new ConnectorMediaError("DNS_RESOLUTION_FAILED", `Could not resolve hostname "${host}" for featured image.`);
  }
  for (const r of records) {
    if (isPrivateOrReservedIp(r.address)) {
      throw new ConnectorMediaError("SSRF_BLOCKED", "Featured image DNS resolved to a private or reserved IP address.");
    }
  }
  return parsed;
}

export function verifyImageMagicBytes(mimeType: string, buf: Buffer): boolean {
  if (buf.byteLength < 4) return false;
  if (mimeType === "image/png") {
    return buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mimeType === "image/jpeg") {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === "image/gif") {
    const hdr = buf.subarray(0, 6).toString("ascii");
    return hdr === "GIF87a" || hdr === "GIF89a";
  }
  if (mimeType === "image/webp") {
    return (
      buf.byteLength >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (mimeType === "image/avif") {
    return buf.byteLength >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp";
  }
  return false;
}

export function detectMimeTypeFromBuffer(buf: Buffer): string | null {
  if (verifyImageMagicBytes("image/png", buf)) return "image/png";
  if (verifyImageMagicBytes("image/jpeg", buf)) return "image/jpeg";
  if (verifyImageMagicBytes("image/webp", buf)) return "image/webp";
  if (verifyImageMagicBytes("image/gif", buf)) return "image/gif";
  if (verifyImageMagicBytes("image/avif", buf)) return "image/avif";
  return null;
}

export async function downloadSafeFeaturedImage(params: {
  url: string;
  maxBytes?: number;
  skipSsrfInTests?: boolean;
  customFetcher?: (url: string) => Promise<{ buffer: Buffer; mimeType: string }>;
}): Promise<{ buffer: Buffer; mimeType: string; extension: string }> {
  const maxBytes = params.maxBytes ?? GWA_MAX_FEATURED_IMAGE_BYTES;

  if (params.customFetcher) {
    const fetched = await params.customFetcher(params.url);
    if (fetched.buffer.byteLength > maxBytes) {
      throw new ConnectorMediaError("IMAGE_TOO_LARGE", `Featured image exceeds ${maxBytes} bytes limit.`);
    }
    const detected = detectMimeTypeFromBuffer(fetched.buffer) || fetched.mimeType;
    if (!ALLOWED_IMAGE_MIME_TYPES.has(detected)) {
      throw new ConnectorMediaError("INVALID_IMAGE_TYPE", `Unsupported image content type: ${detected}`);
    }
    const extension = detected.split("/")[1]?.replace("jpeg", "jpg") || "png";
    return { buffer: fetched.buffer, mimeType: detected, extension };
  }

  let currentUrl = params.skipSsrfInTests
    ? new URL(params.url).toString()
    : (await assertSafePublicMediaUrl(params.url)).toString();

  let res: Response | null = null;
  for (let hop = 0; hop <= 3; hop += 1) {
    res = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "image/*" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new ConnectorMediaError("UNSAFE_REDIRECT", "Image redirect missing Location header.");
      const nextUrl = new URL(loc, currentUrl).toString();
      currentUrl = params.skipSsrfInTests
        ? nextUrl
        : (await assertSafePublicMediaUrl(nextUrl)).toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new ConnectorMediaError(
      "IMAGE_DOWNLOAD_FAILED",
      `Failed to fetch featured image (HTTP ${res?.status ?? 502}).`,
      502
    );
  }

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new ConnectorMediaError("IMAGE_TOO_LARGE", `Featured image Content-Length (${contentLength}) exceeds max allowed bytes.`);
  }

  const arrBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrBuf);
  if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
    throw new ConnectorMediaError("IMAGE_SIZE_INVALID", "Downloaded featured image is empty or exceeds max allowed size.");
  }

  const headerMime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const magicMime = detectMimeTypeFromBuffer(buffer);
  const resolvedMime = magicMime || (ALLOWED_IMAGE_MIME_TYPES.has(headerMime) ? headerMime : null);

  if (!resolvedMime || !verifyImageMagicBytes(resolvedMime, buffer)) {
    throw new ConnectorMediaError("INVALID_IMAGE_BYTES", "Downloaded featured image is not a verified PNG/JPEG/WEBP/GIF/AVIF file.");
  }

  const extension = resolvedMime.split("/")[1]?.replace("jpeg", "jpg") || "png";
  return { buffer, mimeType: resolvedMime, extension };
}
