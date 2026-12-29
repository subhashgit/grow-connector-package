# `growaimaster/website-connector` (PHP & Laravel SDK)

Official Composer package for **PHP, Laravel, and Symfony** implementing **GrowAImaster Website Publishing Protocol v1** with **Native Database Schema Discovery** (`/api/growaimaster/v1`).

> Migrating from `growwithai/website-connector`? Legacy `\GrowWithAI\WebsiteConnector\*` namespaces, `GROWWITHAI_*` environment variables, `.data/growwithai/connector.sqlite`, and `/api/growwithai/v1/*` routes remain 100% compatible via built-in aliases.

## Installation

```bash
composer require growaimaster/website-connector
```

Configure these environment variables (generated for you in **GrowAImaster -> Connected Accounts -> Custom Website -> Credentials**):

```env
GROWAIMASTER_SITE_ID=your_site_id
GROWAIMASTER_KEY_ID=your_key_id
GROWAIMASTER_SIGNING_SECRET=your_signing_secret
```

*(Existing `GROWWITHAI_*` environment variables continue to work automatically.)*

## Option A — Laravel Auto-Discovery (Zero Boilerplate Route Setup)

1. Install with Composer & run connector database migrations (`gwa_nonces` & `gwa_idempotency` only):
   ```bash
   composer require growaimaster/website-connector
   php artisan migrate
   ```
2. Add your `GROWAIMASTER_*` (or `GROWWITHAI_*`) and `APP_URL` variables to Laravel's `.env`.

All Protocol v1 endpoints are automatically mounted under `/api/growaimaster/v1/*` (and legacy `/api/growwithai/v1/*`):
- `GET /api/growaimaster/v1/health`
- `GET /api/growaimaster/v1/capabilities`
- `GET /api/growaimaster/v1/schema` & `/models`
- `POST /api/growaimaster/v1/mapping/validate` & `/mapping/preview`
- `POST /api/growaimaster/v1/articles`
- `POST /api/growaimaster/v1/test-draft`
- `GET|PATCH|PUT|DELETE /api/growaimaster/v1/articles/{externalArticleId}`
- `GET /api/growaimaster/v1/media/{filename}`

Optional config publish:
```bash
php artisan vendor:publish --tag=growaimaster-connector-config
```

## Option B — Generic Custom PHP (1-Line Router + Automatic SQLite / PDO Store)

Route `/api/growaimaster/v1/*` requests to a PHP entrypoint using `GrowAImasterConnector::handleFromEnv()`:

```php
<?php
require_once __DIR__ . '/vendor/autoload.php';

\GrowAImaster\WebsiteConnector\GrowAImasterConnector::handleFromEnv();
```

Render published articles anywhere on your PHP site:
```php
$posts = \GrowAImaster\WebsiteConnector\GrowAImasterConnector::listPublishedArticles();
$post  = \GrowAImaster\WebsiteConnector\GrowAImasterConnector::getPublishedArticleBySlug($slug);
```

Run secret-free CLI diagnostics:
```bash
php -r 'require "vendor/autoload.php"; echo json_encode(\GrowAImaster\WebsiteConnector\GrowAImasterConnector::doctor(), JSON_PRETTY_PRINT) . "\n";'
```

## Upgrading from `growwithai/website-connector`

```bash
composer remove growwithai/website-connector
composer require growaimaster/website-connector
```
Existing `\GrowWithAI\WebsiteConnector\*` imports keep working via autoload aliases until you switch your code to `\GrowAImaster\WebsiteConnector\*`.
