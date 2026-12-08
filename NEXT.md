# NEXT.md: `feat/dashboards-0.1` (`@strutvane/dashboards` 0.1.0)

Branch state for the next session (human or AI). Status as of 2026-12-08, written by an agent session: numbers are *(agent-reported)* until the coordinator re-runs the gate.

## Done

- Scaffold from strutvane-tooling `main` (library profile, copied verbatim): `.claude/`, `.github/` (workflows + scripts), `.editorconfig`, `.gitattributes`, `.gitignore`, `.npmrc`, `biome.base.json`, `tsconfig.base.json`, `vitest.shared.ts`, `vitest.perf.config.ts`, `RELEASE-READINESS.md` (create-once).
- `package.json`: peer + dev `@strutvane/framework` (`^0.4.0` / `0.4.1`), `strutvane` block (`installer`, `commands`, `compat ^0.4.0`), `devEngines` npm ≥ 11.19, exports `.`, `./server`, `./provider`, `./installer`, `./commands`.
- `RFC.md`: 0.1 scope, access model, connections used (only the six), threat model, framework gaps. **Port to the hub `docs/rfcs/` with a number** (coordinator).
- Server slice: definition API (`defineDashboard`, `stat`/`trend`/`table`, `count`/`sum`/`avg`/`min`/`max`, typed column names), schema resolution (no ids/tenant/hidden/secret columns), aggregate engine through the query builder (COUNT push-down, bounded rows otherwise, exact decimals, UTC buckets), period comparison, three gated GET endpoints, per-actor cache keys, rate/concurrency/time limits, RFC 9457 problems from a catalog, provider (config checks, `http.onRequest` `dashboards.serve`, sidebar entries, `DashboardsToken`), installer (`install:dashboards`), generator (`make:dashboard`).
- Tests: real node:sqlite and PGlite (no SQL mocks), attack-style (tenant isolation on both engines, authorization bypass, injection, DoS), type-level misuse (`test/types.test-d.ts`).
- README, CLAUDE.md, TRADEMARKS.md, changeset (`minor` → 0.1.0).

## Results

*(agent-reported, 2026-12-08, Windows, Node 24, npm 11.19.0, framework 0.4.1)*

- `npm ci` then `npm run ci`: **2 runs in a row green** (exit 0). Each: Biome clean; tsc clean; Vitest **9 files, 151 tests passed**, type tests no errors; coverage lines 99.21 / functions 100 / branches 93.55 / statements 97.82 (thresholds 90/90/85/90); tsdown build complete (5 entries).
- `.github/scripts/check-code-rules.mjs` and `check-deps.mjs`: pass.
- Real engines: engine tests run on node:sqlite and PGlite; tenant-isolation tests on both.
- Not run here: the CI matrix (Linux/macOS), tests 3x, `npm audit`, TruffleHog, publint/attw (the synced CI does these on the PR).
- Failures met and fixed during the session: Biome (optional chaining in tests, a precision-losing literal, a stale suppression); `@ts-expect-error` placement after Biome reflowed objects; a provider boot error is wrapped in the framework's `ProviderError` (test asserts the message).

## Half-done / not done

- Not pushed, no PR (the coordinator pushes). The GitHub repo `main` only has README + LICENSE.
- `tooling/manifest.json` needs a target `{ "name": "dashboards", "profile": "library", "note": "@strutvane/dashboards: admin dashboards (stat, trend, top-N) computed on the server." }` so `sync.mjs --check` covers this repo.
- Hub `docs/17-integration-map.md`: add `DashboardsToken` (provided by the app, used by dashboards) and the `http.onRequest` handler `dashboards.serve`.
- `RELEASE-READINESS.md`: gates R1–R9 not filled (needs coordinator evidence).
- npm trusted publisher + `RELEASE_ENABLED` for the repo (the lead).
- `@strutvane/ui` screen for `/dashboards/<name>` (separate ui work; the JSON contract is in `src/shared/contract.ts`).

## Framework gaps (details in RFC.md)

1. No aggregate push-down (`sum`/`avg`/`min`/`max`/`groupBy`, dialect buckets) in the builder: rows are read under `maxRows`.
2. No column list (`select`) on the builder.
3. No shared "aggregatable columns" helper (copied from charts).
4. No devkit helpers for the installer text patches (copied from charts).
5. No shared cross-process rate limiter.
6. No manifest contribution point for add-on endpoints/screens.
7. Core `Provider.boot` gets the core `Application` without `navigation` (structural check used).

## Known follow-ups / review notes

- `toProblem` logs only the error name for unexpected errors (a driver message may quote row values); definition errors keep their message.
- The layout endpoint answers 500 if one widget's columns fail to resolve (boot normally catches this first); could skip and log instead.
- List/layout endpoints are not rate-limited (they only call the PermissionProvider; at most 50 widgets per dashboard).
- Later scope (RFC "Later"): per-user layouts, filters, digests, time zones, more widget kinds.

## How to verify

```bash
cd packages/_work/dashboards   # or a clone of strutvane-dashboards on this branch
npm ci
npm run ci        # Biome → tsc → Vitest + coverage (90/90/85/90) → tsdown; no Docker
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
```
