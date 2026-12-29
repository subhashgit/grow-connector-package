from __future__ import annotations

import argparse
import os
from pathlib import Path
from typing import Dict, List

from .signer import PROTOCOL_VERSION, SDK_VERSION

REQUIRED_VARS = (
    "GROWWITHAI_SITE_ID",
    "GROWWITHAI_KEY_ID",
    "GROWWITHAI_SIGNING_SECRET",
)


def _check_env(cwd: Path) -> Dict[str, bool]:
    status = {k: bool(os.environ.get(k, "").strip()) for k in REQUIRED_VARS}
    for fname in (".env.local", ".env"):
        fpath = cwd / fname
        if not fpath.is_file():
            continue
        for line in fpath.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or "=" not in stripped:
                continue
            key, val = stripped.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key in status and val:
                status[key] = True
    return status


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="growwithai-connector",
        description="GrowWithAI Python Connector SDK CLI utilities",
    )
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("doctor", help="Check environment variables without exposing secrets")
    sub.add_parser("version", help="Print SDK and Protocol versions")

    args = parser.parse_args(argv)
    if args.command == "version":
        print(f"growwithai-website-connector {SDK_VERSION} (protocol v{PROTOCOL_VERSION})")
        return 0

    env_status = _check_env(Path.cwd())
    print(f"GrowWithAI Python Connector v{SDK_VERSION} Diagnostics")
    print("---------------------------------------------")
    for k, ok in env_status.items():
        print(f"{k}: {'CONFIGURED' if ok else 'MISSING'}")
    print("\nQuick integration (FastAPI or Flask):")
    print("  from growwithai_connector import register_growwithai")
    print("  register_growwithai(app)")
    return 0 if all(env_status.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
