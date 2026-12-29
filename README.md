# GrowAImaster Universal Website Connector SDK

Official multi-language SDKs, protocol specification, conformance testing harness, and framework reference applications implementing **GrowAImaster Website Publishing Protocol v1** (`/api/growaimaster/v1` primary, with full backward compatibility for `/api/growwithai/v1`).

## Packages

| Package | Legacy Package | Directory | Ecosystem | Version |
|---|---|---|---|---|
| `@growaimaster/website-connector` | `@growwithai/website-connector` | `packages/website-connector-node/` | npm (Node/TS) | `2.0.0` |
| `@growaimaster/website-connector-core` | `@growwithai/website-connector-core` | `packages/website-connector-core/` | npm (Node/TS) | `2.0.0` |
| `@growaimaster/website-connector-protocol` | `@growwithai/website-connector-protocol` | `packages/website-connector-protocol/` | npm (Node/TS) | `2.0.0` |
| `@growaimaster/website-connector-testing` | `@growwithai/website-connector-testing` | `packages/website-connector-testing/` | npm (Node/TS) | `2.0.0` |
| `growaimaster/website-connector` | `growwithai/website-connector` | `packages/website-connector-php/` | Composer / PHP | `2.0.0` |
| `growaimaster-website-connector` | `growwithai-website-connector` | `packages/website-connector-python/` | PyPI / Python | `1.0.0` |

## Zero-Downtime Migration from `@growwithai/*`

All existing customer integrations on `1.0.0`–`1.2.x` (`GROWWITHAI_*` env vars, `/api/growwithai/v1/*` routes, `X-GWA-*` / `X-GrowWithAI-*` headers, `growwithai_connector` Python imports, `GrowWithAI\WebsiteConnector\*` PHP classes, and `website-connector` CLI command) remain **100% compatible**.

## Reference Examples

- [examples/nextjs](examples/nextjs) — Next.js App Router + `@growaimaster/website-connector/next`
- [examples/express](examples/express) — Express + `createExpressMiddleware` + SQLite (primary + legacy routes)
- [examples/laravel](examples/laravel) — Laravel + `LaravelEloquentAdapter` + PDO SQLite
- [examples/php](examples/php) — Generic PHP 8.1+ + `PdoConnectorStore` + `ConnectorRouter`
- [examples/fastapi](examples/fastapi) — FastAPI + `register_growaimaster_fastapi` + `SqliteConnectorStore`
- [examples/django](examples/django) — Django + `create_django_urlpatterns` + `SqliteConnectorStore`

## Installation

### Node.js / Next.js / Express
```bash
npm install @growaimaster/website-connector
npx @growaimaster/website-connector init
```

### PHP / Laravel / Symfony
```bash
composer require growaimaster/website-connector
```

### Python / FastAPI / Flask / Django (`1.0.0`, `import growaimaster_connector`)
```bash
pip install growaimaster-website-connector
pip install "growaimaster-website-connector[fastapi]"
pip install "growaimaster-website-connector[flask]"
pip install "growaimaster-website-connector[django]"
```

## Quick Start (Next.js App Router)

```ts
// app/api/growaimaster/v1/[[...slug]]/route.ts
export { GET, POST, PUT, PATCH, DELETE } from "@growaimaster/website-connector/next";
```

## Documentation & Specifications

- [Protocol v1 Specification](docs/PROTOCOL_V1_SPEC.md)
- [Framework & Database Installation Guide](docs/INSTALLATION.md)
- [Changelog](CHANGELOG.md)

## Running Tests

```bash
pnpm install
pnpm build
pnpm test
pnpm test:php
pnpm test:python
```
