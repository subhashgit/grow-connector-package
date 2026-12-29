# Installation & Integration Guide

## Required Server Environment Variables

```env
GROWAIMASTER_SITE_ID=gwa_site_your_site_id
GROWAIMASTER_KEY_ID=gwa_key_your_active_key_id
GROWAIMASTER_SIGNING_SECRET=your_one_time_signing_secret
SITE_URL=https://yourwebsite.com
```

*(Legacy `GROWWITHAI_SITE_ID`, `GROWWITHAI_KEY_ID`, `GROWWITHAI_SIGNING_SECRET` env vars remain automatically supported.)*

For zero-downtime key rotation, optionally add during the grace period:

```env
GROWAIMASTER_SECONDARY_KEY_ID=gwa_key_previous_key_id
GROWAIMASTER_SECONDARY_SIGNING_SECRET=your_previous_signing_secret
GROWAIMASTER_SECONDARY_EXPIRES_AT=2026-12-31T00:00:00Z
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
npm install ./dist-artifacts/growaimaster-website-connector-protocol-2.0.0.tgz \
  ./dist-artifacts/growaimaster-website-connector-core-2.0.0.tgz \
  ./dist-artifacts/growaimaster-website-connector-2.0.0.tgz
```

## 2. Framework Mounting

- **Next.js App Router:** `npx @growaimaster/website-connector init` or export `{ GET, POST, PUT, PATCH, DELETE }` from `@growaimaster/website-connector/next` at `app/api/growaimaster/v1/[[...slug]]/route.ts`.
- **Express:** Mount `app.use(["/api/growaimaster/v1", "/api/growwithai/v1"], createExpressMiddleware(...))` **before** `app.use(express.json())`. See [examples/express](../examples/express).
- **Laravel:** Configure `packages/website-connector-php` `GrowAImasterConnectorServiceProvider`, publish config/migrations, or wire `LaravelEloquentAdapter`. See [examples/laravel](../examples/laravel).
- **Generic PHP:** Use `GrowAImasterConnector::handleFromEnv()` or `PdoConnectorStore` + `ConnectorRouter::dispatch(...)` with `/api/growaimaster/v1/*` (or `/api/growwithai/v1/*`). See [examples/php](../examples/php).
- **FastAPI / Flask:** Call `register_growaimaster(app)` or `register_growaimaster_fastapi(app, connector)` / `create_fastapi_router(connector)`. See [examples/fastapi](../examples/fastapi).
- **Django:** Include `create_django_urlpatterns(connector)` in root `urls.py`. See [examples/django](../examples/django).

## 3. Database Adapters

- **Local / Small Sites:** Built-in SQLite (`NodeSqliteConnectorStore`, `PdoConnectorStore`, Python `SqliteConnectorStore`) automatically manages `gwa_articles`, `gwa_nonces`, and `gwa_idempotency`.
- **PostgreSQL / Serverless (`pg`, Prisma, Drizzle):** `createPgNativeBlogAdapter`, `createPrismaNativeBlogAdapter`, `createDrizzleNativeBlogAdapter`, `createPgPoolConnectorStore`.
- **Laravel / Symfony / Django:** `PdoNativeBlogAdapter`, `LaravelEloquentAdapter`, `SqlAlchemyNativeBlogAdapter`, `DjangoOrmNativeBlogAdapter`, `MongoNativeBlogAdapter`.
