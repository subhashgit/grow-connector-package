# `growaimaster-website-connector` (Python SDK — FastAPI, Flask, Django & Custom Python)

Official Python SDK for **GrowAImaster Website Publishing Protocol v1** (`/api/growaimaster/v1`).

- **PyPI:** https://pypi.org/project/growaimaster-website-connector/
- **GitHub:** https://github.com/subhashgit/grow-connector-package
- **Platform:** https://growaimaster.com

> **Migrating from `growwithai-website-connector`?** Existing `from growwithai_connector import ...` imports, `GROWWITHAI_*` environment variables, `.data/growwithai/connector.sqlite`, `X-GWA-*` headers, and `/api/growwithai/v1/*` routes remain **100% supported** via built-in compatibility shims.

## Features

- **Structured Client & Modular API:** `GrowAImasterClient` (`client.py`), `ConnectorAuthenticator` (`auth.py`), Protocol v1 validation (`protocol.py`), `ContentPublisher` + Soft-404 live URL verifier (`publishing.py`), and secret-free diagnostics (`health.py`).
- **One-Line Framework Mounts:** `register_growaimaster(app)` for **FastAPI** and **Flask**, `create_django_urlpatterns()` for **Django**, and `GrowAImasterClient.from_env()` for generic Python apps.
- **Native Database Discovery & Mapping:** `SqliteNativeBlogAdapter`, `SqlAlchemyNativeBlogAdapter` (PostgreSQL / MySQL / SQLite), `DjangoOrmNativeBlogAdapter`, and `MongoNativeBlogAdapter` (PyMongo dot-path & nested documents). Raw database credentials never leave your server.
- **Enterprise Request Security:** HMAC-SHA256 canonical signing (`v1=`), 300s timestamp enforcement, persistent nonce replay defense (`409`), idempotent publish retries, primary/secondary key rotation, SSRF-safe media downloads, and HTML XSS sanitization.
- **CLI Utilities:** `growaimaster-connector doctor`, `growaimaster-connector discover`, `growaimaster-connector version`.

## Installation

```bash
pip install growaimaster-website-connector
# Framework extras:
pip install "growaimaster-website-connector[fastapi]"
pip install "growaimaster-website-connector[flask]"
pip install "growaimaster-website-connector[django]"
```

Configure server-side credentials generated in **GrowAImaster → Connected Accounts → Custom Website**:

```env
GROWAIMASTER_SITE_ID=your_site_id
GROWAIMASTER_KEY_ID=your_key_id
GROWAIMASTER_SIGNING_SECRET=your_signing_secret
```

## Quick Start

### 1. FastAPI
```python
from fastapi import FastAPI
from growaimaster_connector import register_growaimaster

app = FastAPI()
register_growaimaster(app)  # Mounts /api/growaimaster/v1/* (and /api/growwithai/v1/*)
```

### 2. Flask
```python
from flask import Flask
from growaimaster_connector import register_growaimaster

app = Flask(__name__)
register_growaimaster(app)  # Registers /api/growaimaster/v1/* Blueprint
```

### 3. Django (`urls.py`)
```python
from growaimaster_connector import create_django_urlpatterns

urlpatterns = [
    *create_django_urlpatterns(),
]
```

### 4. Generic Python Application (`GrowAImasterClient`)
```python
import growaimaster_connector

client = growaimaster_connector.GrowAImasterClient.from_env()
print(client.doctor())
status, payload = client.health()
```

### Verify Diagnostics
```bash
growaimaster-connector doctor
```
