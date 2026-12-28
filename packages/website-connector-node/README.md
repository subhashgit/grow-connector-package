# `@growwithai/website-connector`

Official server-side Node.js / TypeScript SDK for **GrowWithAI Website Publishing Protocol v1** (`/api/growwithai/v1`).

Supports:
- **Next.js App Router** (`@growwithai/website-connector/next`)
- **Express** (`@growwithai/website-connector/express`)
- **Node HTTP** (`createNodeHttpHandler`)
- **Built-in Persistent Adapters**: Node SQLite (`NodeSqliteConnectorStore`), PostgreSQL `pg` (`createPgPoolConnectorStore`), Prisma (`createPrismaConnectorAdapter`), Drizzle / Sequelize / TypeORM (`createCustomDatabaseAdapter`)

## Quick Start (Next.js App Router)

```ts
// app/api/growwithai/v1/[[...slug]]/route.ts
import {
  createNextAppRouterHandler,
  createNodeSqliteConnectorStore,
  loadConnectorCredentialsFromEnv,
} from "@growwithai/website-connector";

const store = createNodeSqliteConnectorStore({
  dbPath: process.env.GWA_SQLITE_PATH || "./data/growwithai-blog.db",
  siteUrl: process.env.SITE_URL || "https://example.com",
});

export const { GET, POST, PATCH } = createNextAppRouterHandler({
  credentials: loadConnectorCredentialsFromEnv(),
  adapter: store,
  nonceStore: store,
  idempotencyStore: store,
  operationStore: store,
});
```
