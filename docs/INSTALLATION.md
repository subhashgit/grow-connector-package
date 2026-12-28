# Installation & Integration Guide

## Required Server Environment Variables

```env
GROWWITHAI_SITE_ID=gwa_site_your_site_id
GROWWITHAI_KEY_ID=gwa_key_your_active_key_id
GROWWITHAI_SIGNING_SECRET=your_one_time_signing_secret
SITE_URL=https://yourwebsite.com
```

For zero-downtime key rotation, optionally add during the grace period:

```env
GROWWITHAI_SECONDARY_KEY_ID=gwa_key_previous_key_id
GROWWITHAI_SECONDARY_SIGNING_SECRET=your_previous_signing_secret
GROWWITHAI_SECONDARY_EXPIRES_AT=2026-12-31T00:00:00Z
```

---

## 1. TypeScript / Node.js Local Workspace & Packaging Build

```bash
pnpm install
pnpm build
pnpm pack:sdk
```

Generated tarballs appear in `dist-artifacts/` and can be tested directly in external projects:

```bash
npm install ./dist-artifacts/growwithai-website-connector-protocol-1.0.0.tgz \
  ./dist-artifacts/growwithai-website-connector-core-1.0.0.tgz \
  ./dist-artifacts/growwithai-website-connector-1.0.0.tgz
```

## 2. Framework Mounting

- **Next.js App Router:** Mount `createNextAppRouterHandler` at `app/api/growwithai/v1/[[...slug]]/route.ts` (`export const { GET, POST, PATCH } = ...`). See [examples/nextjs](../examples/nextjs).
- **Express:** Mount `app.use('/api/growwithai/v1', createExpressMiddleware(...))` **before** `app.use(express.json())` so SHA-256 hashes exact request bytes. See [examples/express](../examples/express).
- **Laravel:** Configure `packages/website-connector-php` `GrowWithAiConnectorServiceProvider`, publish config/migrations (`gwa_nonces`, `gwa_idempotency`), or wire `LaravelEloquentAdapter`. See [examples/laravel](../examples/laravel).
- **Generic PHP:** Use `PdoConnectorStore` + `ConnectorRouter::dispatch(...)` with Nginx/Apache routing `/api/growwithai/v1/*` to `public/index.php`. See [examples/php](../examples/php).
- **FastAPI:** Mount `app.include_router(create_fastapi_router(connector))`. See [examples/fastapi](../examples/fastapi).
- **Django:** Include `create_django_urlpatterns(connector)` in root `urls.py`. See [examples/django](../examples/django).

## 3. Database Adapters

- **Local / Small Sites:** Built-in SQLite (`NodeSqliteConnectorStore`, `PdoConnectorStore`, Python `SqliteConnectorStore`) automatically manages `gwa_articles`, `gwa_nonces`, and `gwa_idempotency`.
- **PostgreSQL / Serverless (`pg`):** Use `createPgPoolConnectorStore({ pool, siteUrl })`.
- **Prisma:** Use `createPrismaConnectorAdapter({ prisma, ... })`.
- **Laravel / Django:** Use `LaravelEloquentAdapter` or Python `CustomCallbackAdapter`.
