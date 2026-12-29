# `@growaimaster/website-connector`

Official server-side Node.js / TypeScript SDK for **GrowAImaster Website Publishing Protocol v1** (`/api/growaimaster/v1`).

> Migrating from `@growwithai/website-connector`? Existing `/api/growwithai/v1` routes, `GROWWITHAI_*` environment variables, and `.data/growwithai` SQLite/JSON stores continue to work out of the box.

Supports:
- **Next.js App Router** (`@growaimaster/website-connector/next`) — 1-line setup + automatic `next/cache` revalidation
- **Express** (`@growaimaster/website-connector/express`) and **NestJS** (`@growaimaster/website-connector/nestjs`)
- **Native Database Schema Discovery & Mapping**: PostgreSQL (`createPgNativeBlogAdapter`), MySQL/MariaDB (`createMysqlNativeBlogAdapter`), SQLite (`createSqliteNativeBlogAdapter`), MongoDB (`createMongoNativeBlogAdapter`), Prisma (`prismaDmmfToGwaModels`), Drizzle (`drizzleTablesToGwaModels`)
- **Built-in Persistent Adapters**: Node SQLite (`NodeSqliteConnectorStore`), atomic file store (`JsonFileConnectorStore`), PostgreSQL `pg` (`createPgPoolConnectorStore`), Prisma, Drizzle / Sequelize / TypeORM
- **CLI Commands**: `npx @growaimaster/website-connector init`, `doctor`, `discover`, and `version`

## Quick Start (Next.js App Router — 4 Steps)

1. Install the SDK:
   ```bash
   npm install @growaimaster/website-connector
   ```
2. Add your generated credentials to `.env.local`:
   ```env
   GROWAIMASTER_SITE_ID=gwa_site_...
   GROWAIMASTER_KEY_ID=gwa_key_...
   GROWAIMASTER_SIGNING_SECRET=your_one_time_signing_secret
   ```
3. Register the automatic Next.js route once (automatically via CLI or 1 line manually):
   ```bash
   npx @growaimaster/website-connector init
   ```
   This creates `app/api/growaimaster/v1/[[...slug]]/route.ts` (or `src/app/...`) containing:
   ```ts
   export { GET, POST, PUT, PATCH, DELETE } from "@growaimaster/website-connector/next";
   ```
4. Restart or redeploy your Next.js app and click **Test My Website Connection** in GrowAImaster.

### Upgrading from `@growwithai/website-connector`
```bash
npm uninstall @growwithai/website-connector
npm install @growaimaster/website-connector
```
Update your route import from `@growwithai/website-connector/next` to `@growaimaster/website-connector/next`. Existing `GROWWITHAI_*` environment variables and `/api/growwithai/v1` endpoints remain supported without downtime.
