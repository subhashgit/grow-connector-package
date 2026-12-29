from __future__ import annotations

import argparse
import os
from pathlib import Path
from typing import Dict, List

from .signer import PROTOCOL_VERSION, SDK_VERSION

REQUIRED_GROUPS = (
    ("GROWAIMASTER_SITE_ID", "GROWWITHAI_SITE_ID"),
    ("GROWAIMASTER_KEY_ID", "GROWWITHAI_KEY_ID"),
    ("GROWAIMASTER_SIGNING_SECRET", "GROWWITHAI_SIGNING_SECRET"),
)


def _check_env(cwd: Path) -> Dict[str, bool]:
    status = {
        primary: bool(os.environ.get(primary, "").strip() or os.environ.get(legacy, "").strip())
        for primary, legacy in REQUIRED_GROUPS
    }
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
            if not val:
                continue
            for primary, legacy in REQUIRED_GROUPS:
                if key in (primary, legacy):
                    status[primary] = True
    return status


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="growaimaster-connector",
        description="GrowAImaster Python Connector SDK CLI utilities",
    )
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("doctor", help="Check environment variables without exposing secrets")
    sub.add_parser("discover", help="Detect Python web framework, ORM, and SQLite/SQLAlchemy setup")
    sub.add_parser("version", help="Print SDK and Protocol versions")

    args = parser.parse_args(argv)
    if args.command == "version":
        print(f"growaimaster-website-connector {SDK_VERSION} (protocol v{PROTOCOL_VERSION})")
        return 0
    if args.command == "discover":
        import importlib.util

        frameworks = [f for f in ("fastapi", "flask", "django") if importlib.util.find_spec(f) is not None]
        orms = [o for o in ("sqlalchemy", "pymongo", "psycopg", "pymysql") if importlib.util.find_spec(o) is not None]
        print(f"Detected frameworks: {', '.join(frameworks) or 'None'}")
        print(f"Detected DB/ORM drivers: {', '.join(orms) or 'sqlite3 (stdlib)'}")
        return 0

    env_status = _check_env(Path.cwd())
    print(f"GrowAImaster Python Connector v{SDK_VERSION} Diagnostics")
    print("--------------------------------------------------")
    for k, ok in env_status.items():
        print(f"{k}: {'CONFIGURED' if ok else 'MISSING'}")
    print("\nQuick integration (FastAPI or Flask):")
    print("  from growaimaster_connector import register_growaimaster")
    print("  register_growaimaster(app)")
    return 0 if all(env_status.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
