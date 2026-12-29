# Changelog

All notable changes to the **GrowAImaster Universal Website Connector SDK Ecosystem** are documented here.

## [2.0.0] - 2026-12-29

### Changed (GrowAImaster Complete SDK Rebranding)
- Rebranded official package coordinates across all ecosystems:
  - Node.js / npm: `@growaimaster/website-connector`, `@growaimaster/website-connector-core`, `@growaimaster/website-connector-protocol`, `@growaimaster/website-connector-testing`
  - Python / PyPI: `growaimaster-website-connector` (import `growaimaster_connector`, CLI `growaimaster-connector`)
  - PHP / Composer: `growaimaster/website-connector` (namespace `GrowAImaster\WebsiteConnector\`, `GrowAImasterConnector`, `GrowAImasterConnectorServiceProvider`)
- Updated primary endpoint path to `/api/growaimaster/v1` and primary env variables to `GROWAIMASTER_SITE_ID`, `GROWAIMASTER_KEY_ID`, `GROWAIMASTER_SIGNING_SECRET`.
- Updated repository, homepage (`https://growaimaster.com`), documentation, examples, and CI workflows.

### Backward Compatibility (Zero Breaking Changes)
- Continues mounting legacy `/api/growwithai/v1/*` route aliases automatically across Next.js App Router, Express, FastAPI, Flask, Django, Laravel, Symfony, and Generic PHP routers.
- Continues falling back seamlessly to `GROWWITHAI_*` env variables and `.data/growwithai/` SQLite paths when present.
- Includes legacy Python `growwithai_connector` pass-through module, `growwithai-connector` CLI alias, `register_growwithai` helpers, `website-connector` Node CLI alias, `GrowWithAiConnectorRouter` TS export alias, and PHP lazy `spl_autoload_register` `class_alias` compatibility (`GrowWithAI\WebsiteConnector\*` -> `GrowAImaster\WebsiteConnector\*`).

## [1.0.0] - 2026-12-28

### Added
- Initial public release of `@growwithai/*`, `growwithai/website-connector`, and `growwithai-website-connector` implementing Protocol v1 (`2026-01`).
