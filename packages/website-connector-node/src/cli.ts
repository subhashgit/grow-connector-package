#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const command = (args[0] || "init").toLowerCase();
const force = args.includes("--force");
const cwd = process.cwd();

const APP_ROUTE_CONTENT = `export { GET, POST, PUT, PATCH, DELETE } from "@growaimaster/website-connector/next";\n`;
const PAGES_ROUTE_CONTENT = `import {
  createNodeHttpHandler,
  getDefaultNextConnectorStore,
  loadConnectorCredentialsFromEnv,
} from "@growaimaster/website-connector";

export const config = { api: { bodyParser: false } };

export default function handler(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const store = getDefaultNextConnectorStore();
  return createNodeHttpHandler({
    credentials: loadConnectorCredentialsFromEnv(process.env),
    adapter: store,
    nonceStore: store,
    idempotencyStore: store,
    operationStore: store,
    framework: "nextjs",
    requireHttps: process.env.NODE_ENV === "production",
  })(req, res);
}
`;

function detectEnvVars(): Record<string, boolean> {
  const groups: Array<{ primary: string; legacy: string }> = [
    { primary: "GROWAIMASTER_SITE_ID", legacy: "GROWWITHAI_SITE_ID" },
    { primary: "GROWAIMASTER_KEY_ID", legacy: "GROWWITHAI_KEY_ID" },
    { primary: "GROWAIMASTER_SIGNING_SECRET", legacy: "GROWWITHAI_SIGNING_SECRET" },
  ];

  const found: Record<string, boolean> = {};
  for (const g of groups) {
    found[g.primary] = Boolean(process.env[g.primary]?.trim() || process.env[g.legacy]?.trim());
  }

  for (const file of [".env.local", ".env"]) {
    const full = path.join(cwd, file);
    if (!fs.existsSync(full)) continue;
    const raw = fs.readFileSync(full, "utf8");
    for (const g of groups) {
      for (const key of [g.primary, g.legacy]) {
        const match = raw.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)\\s*$`, "m"));
        if (match && match[1] && match[1].replace(/["']/g, "").trim().length > 0) {
          found[g.primary] = true;
        }
      }
    }
  }
  return found;
}

function runInit() {
  const hasTs = fs.existsSync(path.join(cwd, "tsconfig.json"));
  const ext = hasTs ? "ts" : "js";
  const srcApp = path.join(cwd, "src", "app");
  const rootApp = path.join(cwd, "app");
  const srcPages = path.join(cwd, "src", "pages");
  const rootPages = path.join(cwd, "pages");

  let targetFile = "";
  let legacyTargetFile = "";
  let content = "";

  if (fs.existsSync(srcApp)) {
    targetFile = path.join(srcApp, "api", "growaimaster", "v1", "[[...slug]]", `route.${ext}`);
    legacyTargetFile = path.join(srcApp, "api", "growwithai", "v1", "[[...slug]]", `route.${ext}`);
    content = APP_ROUTE_CONTENT;
  } else if (fs.existsSync(rootApp)) {
    targetFile = path.join(rootApp, "api", "growaimaster", "v1", "[[...slug]]", `route.${ext}`);
    legacyTargetFile = path.join(rootApp, "api", "growwithai", "v1", "[[...slug]]", `route.${ext}`);
    content = APP_ROUTE_CONTENT;
  } else if (fs.existsSync(srcPages) || fs.existsSync(rootPages)) {
    const basePages = fs.existsSync(srcPages) ? srcPages : rootPages;
    targetFile = path.join(basePages, "api", "growaimaster", "v1", `[...slug].${ext}`);
    legacyTargetFile = path.join(basePages, "api", "growwithai", "v1", `[...slug].${ext}`);
    content = PAGES_ROUTE_CONTENT;
  } else {
    console.error(
      "Could not detect a Next.js `app/`, `src/app/`, `pages/`, or `src/pages/` directory in " + cwd
    );
    process.exitCode = 1;
    return;
  }

  const relPath = path.relative(cwd, targetFile);
  if (fs.existsSync(targetFile) && !force) {
    console.log(`GrowAImaster route already exists at ${relPath} (pass --force to overwrite).`);
  } else {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, content, "utf8");
    console.log(`Created GrowAImaster Connector route: ${relPath}`);
  }

  if (legacyTargetFile && fs.existsSync(legacyTargetFile)) {
    const relLegacy = path.relative(cwd, legacyTargetFile);
    console.log(`Detected existing legacy compatibility route at ${relLegacy} (kept intact).`);
  }

  const envStatus = detectEnvVars();
  const missing = Object.entries(envStatus)
    .filter(([, present]) => !present)
    .map(([k]) => k);

  if (missing.length > 0) {
    console.log("");
    console.log("Next step: Add these variables to .env.local (copied from GrowAImaster Setup):");
    for (const k of missing) {
      console.log(`  ${k}=...`);
    }
    console.log("Note: Legacy GROWWITHAI_* variables also remain supported.");
    console.log("Then restart or redeploy your Next.js app and click 'Test My Website Connection' in GrowAImaster.");
  } else {
    console.log("Environment variables verified present (GROWAIMASTER_SITE_ID, GROWAIMASTER_KEY_ID, GROWAIMASTER_SIGNING_SECRET or legacy GROWWITHAI_*).");
    console.log("Restart or redeploy your Next.js app and click 'Test My Website Connection' in GrowAImaster.");
  }
}

function runDoctor() {
  const candidates = [
    "src/app/api/growaimaster/v1/[[...slug]]/route.ts",
    "src/app/api/growaimaster/v1/[[...slug]]/route.js",
    "app/api/growaimaster/v1/[[...slug]]/route.ts",
    "app/api/growaimaster/v1/[[...slug]]/route.js",
    "src/pages/api/growaimaster/v1/[...slug].ts",
    "pages/api/growaimaster/v1/[...slug].ts",
    "src/app/api/growwithai/v1/[[...slug]]/route.ts",
    "src/app/api/growwithai/v1/[[...slug]]/route.js",
    "app/api/growwithai/v1/[[...slug]]/route.ts",
    "app/api/growwithai/v1/[[...slug]]/route.js",
    "src/pages/api/growwithai/v1/[...slug].ts",
    "pages/api/growwithai/v1/[...slug].ts",
  ];
  const foundRoute = candidates.find((p) => fs.existsSync(path.join(cwd, p)));
  const envStatus = detectEnvVars();
  console.log("GrowAImaster Connector Diagnostics");
  console.log("----------------------------------");
  console.log(
    `Route registered: ${foundRoute ? `YES (${foundRoute})` : "NO (run `npx @growaimaster/website-connector init`)"}`
  );
  for (const [k, ok] of Object.entries(envStatus)) {
    console.log(`${k}: ${ok ? "CONFIGURED" : "MISSING"}`);
  }
}

function runDiscover() {
  const pkgPath = path.join(cwd, "package.json");
  const pkg = fs.existsSync(pkgPath)
    ? (JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      })
    : {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const framework = deps.next
    ? "Next.js"
    : deps["@nestjs/core"]
      ? "NestJS"
      : deps.express
        ? "Express"
        : "Node.js";
  const orms = ["prisma", "@prisma/client", "drizzle-orm", "typeorm", "sequelize", "mongoose"].filter(
    (k) => Boolean(deps[k])
  );
  const dbs = ["pg", "mysql2", "mariadb", "mongodb", "sqlite3", "better-sqlite3"].filter((k) =>
    Boolean(deps[k])
  );
  const schemaHints = [
    "prisma/schema.prisma",
    "src/db/schema.ts",
    "src/db/schema/index.ts",
    "drizzle.config.ts",
    "ormconfig.json",
  ].filter((p) => fs.existsSync(path.join(cwd, p)));

  console.log("GrowAImaster Project Discovery");
  console.log("------------------------------");
  console.log(`Detected framework: ${framework}`);
  console.log(`Detected ORMs: ${orms.length ? orms.join(", ") : "None detected (raw SQL / custom)"}`);
  console.log(`Detected DB drivers: ${dbs.length ? dbs.join(", ") : "None detected"}`);
  console.log(`Schema files: ${schemaHints.length ? schemaHints.join(", ") : "None"}`);
}

if (command === "doctor") {
  runDoctor();
} else if (command === "discover") {
  runDiscover();
} else if (command === "version" || command === "--version" || command === "-v") {
  console.log("@growaimaster/website-connector 2.0.0 (protocol v1.0)");
} else if (command === "init" || command === "setup") {
  runInit();
} else {
  console.log("Usage:");
  console.log("  npx @growaimaster/website-connector init [--force]");
  console.log("  npx @growaimaster/website-connector doctor");
  console.log("  npx @growaimaster/website-connector discover");
  console.log("  npx @growaimaster/website-connector version");
}
