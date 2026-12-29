# CLAUDE.md: Strutvane Dashboards (`@strutvane/dashboards`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Admin dashboards for Strutvane apps (Filament widgets / Nova metrics): dashboards declared in code (`defineDashboard` + `stat` / `trend` / `table` widgets), computed on the server through the framework's query builder (tenant scope, soft deletes, the model's class policy and the `viewAny` row filter), served as JSON under `/api/_dashboards`, with an admin screen each (RFC-0016, `widget-grid`, drawn by `@strutvane/ui`). An **add-on**: depends only on the published `@strutvane/framework` (peer + dev) through its subpaths (`/`, `/core`, `/contracts`, `/database`, `/devkit`, `/console`), never on another add-on (not even `@strutvane/charts`, whose column rule and installer patches are copied on purpose).

## Status

- 0.2.0 is on npm `latest` (checked 2026-12-19 with `npm view`): RFC-0016 screens, `display`, `chart`; peer and `strutvane.compat` `^0.5.0`. 0.2.1 (widget isolation, charts 0.1.2 parity) is on `fix/0.2.1-widget-isolation`, PR #12. See `NEXT.md`, `RFC.md` and `RELEASE-READINESS.md`.

## Code map

| Path | What |
|---|---|
| `src/shared/contract.ts` | The wire format (`version: 1`), browser-safe |
| `src/shared/period.ts` | UTC periods, windows and buckets |
| `src/shared/messages.ts` | The message catalog (RFC-0003) |
| `src/server/define.ts` | `defineDashboard`, widget builders, aggregate helpers, definition and schema checks |
| `src/server/columns.ts` | Which columns a widget may use (never ids, tenant, hidden per `Model.metadata()`, secret-named, auth bookkeeping `two_factor_*`/`current_team_id`, long text); unique columns; internal tables (except `users`, and that only with tenancy off or a tenant column) |
| `src/server/engine.ts` | The aggregate engine (builder only; SQL `aggregate()` per window, bounded rows for a record-reading `view`, a string table on MySQL/MariaDB, a refused sum) |
| `src/server/numbers.ts` | Exact accumulation (scaled bigints for decimals) |
| `src/server/handler.ts` | Endpoints, access checks (class policy AND PermissionProvider), per-request memo, cache keys, error mapping |
| `src/server/policy.ts` | Class-policy access as the CRUD API applies it (viewAny, list scope, readable fields, per-row view) |
| `src/server/limiter.ts` | Per-actor rate limit (every endpoint), per-request time budget, concurrency, per-actor in-flight cap, coalescing |
| `src/server/problems.ts` | RFC 9457 problems |
| `src/server/report.ts` | The only `console` use (`strutvane.allowConsole`): the framed `APP_ENV=local` report of a switched-off widget |
| `src/provider.ts` | Provider: config, `http.onRequest` (`dashboards.serve`), screens (navigation only as the pre-0.5 fallback), `DashboardsToken` |
| `src/screens.ts` | One RFC-0016 `widget-grid` screen per dashboard (catalog-key labels with fallbacks) |
| `src/installer.ts`, `src/install/patch.ts` | `node strut add dashboards` (`install:dashboards` from framework 0.5) |
| `src/commands.ts` | `node strut make:dashboard` |
| `test/` | Real engines (node:sqlite, PGlite), attack-style tests, type-level tests (`*.test-d.ts`); `test/integration/` real MySQL 8.4 / PostgreSQL 18 containers (`npm run test:integration`, not in `npm run ci`) |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker needed.
- `npm run test:integration`: Docker; containers named `${DASHBOARDS_IT_PREFIX:-sv-dashboards-it}-*`, removed afterwards.

## Gotchas

- Widgets aggregate in SQL through framework 0.5 `aggregate()` (RFC-0014); `test/support/legacy-engine.ts` is the 0.2 row engine, kept verbatim as the reference for `test/server/equivalence.test.ts`. Never import it from `src/`.
- An invalid widget (schema-dependent) is switched off and reported, never a boot failure (0.2.1, same line as `@strutvane/charts`); in the handler any failed check is a 404 logged once per schema (`widgetSchemaToken`). Shape mistakes still throw in `stat`/`trend`/`table`/`defineDashboard`.
- A `table` on a string column (or non-numeric related ids) sets `openKeys: true`: its keys are untrusted text. Bump `CACHE_GENERATION` in `handler.ts` whenever a cached result's shape must not be reused.
- Test files run one at a time (`fileParallelism: false`): the ORM's connection and schema registry are process-wide.
- `@ts-expect-error` in `test/types.test-d.ts` must sit on the line that errors (Biome may reflow objects).
- The installer **never edits app-owned authorization files** (`app/policies/*`; the lead's decision, 2026-12-13). The generated `app/dashboards/index.ts` has no dashboard, only a guide: the skeleton's `UserPolicy` lets nobody list users, so an example on `User` would be empty (J-03). The README shows the `UserPolicy` a developer can write; `test/example.test.ts` runs that exact block and type-checks/boots the generated files from a temp app under `.vitest/`.
- Synced files (see ECOSYSTEM §5) come from strutvane-tooling; this repo is not yet a target in `tooling/manifest.json` (see NEXT.md).
