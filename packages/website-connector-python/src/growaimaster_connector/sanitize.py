from __future__ import annotations

import html
import re
import time

ALLOWED_TAGS = {
    "article", "section", "header", "footer",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "br", "hr", "blockquote", "pre", "code",
    "ul", "ol", "li", "dl", "dt", "dd",
    "a", "strong", "b", "em", "i", "u", "s", "mark", "small", "sub", "sup",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td",
    "figure", "figcaption", "img", "div", "span",
}

STRIP_BLOCKS = ("script", "style", "iframe", "object", "embed", "applet", "form", "svg", "math", "template")
ALLOWED_ATTRS = {"href", "target", "rel", "src", "alt", "title", "width", "height", "loading", "class", "id", "colspan", "rowspan"}
ATTR_RE = re.compile(r'([a-zA-Z_:.-]+)(?:\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s"\'=<>`]+)))?')
TAG_RE = re.compile(r"<(\/?)([a-zA-Z0-9-]+)([^>]*)>")


def _is_safe_uri(val: str, attr: str) -> bool:
    collapsed = re.sub(r"[\x00-\x20]+", "", html.unescape(val)).lower()
    if re.match(r"^(javascript|vbscript|data):", collapsed):
        return False
    return (
        collapsed.startswith("https://")
        or collapsed.startswith("http://")
        or collapsed.startswith("/")
        or collapsed.startswith("./")
        or collapsed.startswith("#")
        or (attr == "href" and collapsed.startswith("mailto:"))
    )


def sanitize_html(raw_html: str) -> str:
    if not raw_html:
        return ""
    cleaned = raw_html
    for tag in STRIP_BLOCKS:
        cleaned = re.sub(rf"<{tag}\b[^>]*>.*?</{tag}\s*>", "", cleaned, flags=re.IGNORECASE | re.DOTALL)
        cleaned = re.sub(rf"<{tag}\b[^>]*/?>", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<!--.*?-->", "", cleaned, flags=re.DOTALL)

    def _clean_tag(m: re.Match[str]) -> str:
        closing, raw_tag, raw_attrs = m.group(1), m.group(2).lower(), m.group(3)
        if raw_tag not in ALLOWED_TAGS:
            return ""
        if closing == "/":
            return f"</{raw_tag}>"
        out_attrs = []
        has_blank = False
        has_rel = False
        for am in ATTR_RE.finditer(raw_attrs):
            name = am.group(1).lower()
            if name not in ALLOWED_ATTRS or name.startswith("on"):
                continue
            val = am.group(2) if am.group(2) is not None else (am.group(3) if am.group(3) is not None else (am.group(4) or ""))
            if name in ("href", "src") and not _is_safe_uri(val, name):
                if name == "href":
                    out_attrs.append('href="#"')
                continue
            if name == "target" and val.strip() == "_blank":
                has_blank = True
            if name == "rel":
                has_rel = True
            out_attrs.append(f'{name}="{html.escape(val, quote=True)}"')
        if raw_tag == "a" and has_blank and not has_rel:
            out_attrs.append('rel="noopener noreferrer"')
        self_closing = raw_attrs.strip().endswith("/") or raw_tag in {"br", "hr", "img"}
        attr_str = f" {' '.join(out_attrs)}" if out_attrs else ""
        return f"<{raw_tag}{attr_str}{' /' if self_closing else ''}>"

    return TAG_RE.sub(_clean_tag, cleaned)


def sanitize_slug(raw: str) -> str:
    s = re.sub(r"[^a-z0-9-]+", "-", raw.lower().strip()).strip("-")
    return s[:140] if s else f"article-{int(time.time())}"
