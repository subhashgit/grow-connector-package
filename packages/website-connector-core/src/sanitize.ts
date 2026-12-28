const ALLOWED_TAGS = new Set([
  "article",
  "section",
  "header",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "code",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "a",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "mark",
  "small",
  "sub",
  "sup",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "figure",
  "figcaption",
  "img",
  "div",
  "span",
]);

const STRIP_WITH_INNER_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "svg",
  "math",
  "template",
]);

const ALLOWED_ATTRS = new Set([
  "href",
  "target",
  "rel",
  "src",
  "alt",
  "title",
  "width",
  "height",
  "loading",
  "class",
  "id",
  "colspan",
  "rowspan",
]);

function isSafeUri(val: string, attrName: string): boolean {
  const decoded = val
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/[\u0000-\u0020]+/g, "")
    .toLowerCase();
  if (/^(javascript|vbscript|data):/i.test(decoded)) {
    return false;
  }
  if (attrName === "src" || attrName === "href") {
    return (
      decoded.startsWith("https://") ||
      decoded.startsWith("http://") ||
      decoded.startsWith("/") ||
      decoded.startsWith("./") ||
      decoded.startsWith("#") ||
      (attrName === "href" && decoded.startsWith("mailto:"))
    );
  }
  return true;
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Dependency-free strict HTML allowlist sanitizer so customer servers running Next.js,
 * Express, Node, or Serverless runtimes strip active payloads (`script`, `iframe`, `on*`,
 * `javascript:` URIs) while preserving structured article HTML.
 */
export function sanitizeArticleHtml(rawHtml: string): string {
  let html = String(rawHtml || "");
  if (!html) return "";

  // Drop dangerous blocks including their inner text cleanly
  for (const tag of STRIP_WITH_INNER_CONTENT) {
    const blockRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    const selfCloseRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi");
    html = html.replace(blockRe, "").replace(selfCloseRe, "");
  }

  // Strip HTML comments
  html = html.replace(/<!--[\s\S]*?-->/g, "");

  // Clean each remaining tag
  return html.replace(/<(\/?)([a-zA-Z0-9-]+)([^>]*)>/g, (_full, closingSlash: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      return "";
    }
    if (closingSlash === "/") {
      return `</${tag}>`;
    }

    const attrsOut: string[] = [];
    const attrRe = /([a-zA-Z_:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m: RegExpExecArray | null;
    let hasBlankTarget = false;
    let hasRel = false;

    while ((m = attrRe.exec(rawAttrs || "")) !== null) {
      const attrName = m[1].toLowerCase();
      if (!ALLOWED_ATTRS.has(attrName) || attrName.startsWith("on")) {
        continue;
      }
      const attrVal = m[2] ?? m[3] ?? m[4] ?? "";
      if ((attrName === "href" || attrName === "src") && !isSafeUri(attrVal, attrName)) {
        if (attrName === "href") {
          attrsOut.push(`href="#"`);
        }
        continue;
      }
      if (attrName === "target" && attrVal.trim() === "_blank") {
        hasBlankTarget = true;
      }
      if (attrName === "rel") {
        hasRel = true;
      }
      attrsOut.push(`${attrName}="${escapeAttr(attrVal)}"`);
    }

    if (tag === "a" && hasBlankTarget && !hasRel) {
      attrsOut.push(`rel="noopener noreferrer"`);
    }

    const isSelfClosing = rawAttrs.trim().endsWith("/") || tag === "br" || tag === "hr" || tag === "img";
    const attrStr = attrsOut.length ? ` ${attrsOut.join(" ")}` : "";
    return `<${tag}${attrStr}${isSelfClosing ? " /" : ""}>`;
  });
}

export function sanitizeSlug(raw: string): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 140);
  return cleaned || `article-${Date.now()}`;
}
