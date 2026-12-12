# NEXT.md: `feat/dashboards-0.1` (`@strutvane/dashboards` 0.1.0)

## `fix/0.1.1` (2026-12-12/13, agent for the account A coordinator): 0.1.1 patch, not merged (PR #8)

From the acceptance run of 2026-12-12 (`packages/_work/_acceptance/ACCEPTANCE-2026-12-12.md`, J-03, J-05, J-07, J-08, J-12):
- **J-03 root cause:** the skeleton's `UserPolicy` has only `view` (own record), so `viewAny` on users is refused for everyone, admins included; the handler applies the class policy like the CRUD API, so both example widgets on `User` were hidden (404). Verified live on the acceptance app (restored afterwards).
- **J-03 fix (the lead's decision, 2026-12-13: "No, safer fix"; the first version edited `UserPolicy` and was dropped):** the installer never edits `app/policies/*`. `app/dashboards/index.ts` now has no dashboard, only a commented guide; the last install message (`NEXT_STEPS`) says: `make:dashboard` on your own model, and for users, the rules to add to `UserPolicy` yourself and what else they open. The README has the full `UserPolicy` example. `EMPTY_DASHBOARDS_TEMPLATE` is now a deprecated alias of `DASHBOARDS_TEMPLATE`; `INSTALL_PATHS.userModel` is no longer read (kept for compatibility).
- **J-08:** `uninstall` deletes the files install wrote while unchanged (also 0.1.0's index files) and names kept files that import the package.
- Tests: `test/example.test.ts` (generated index + provider type-check with strict settings via `tsc` and boot through `createApp`; control: skeleton `UserPolicy` hides a users dashboard from an admin; the README's `UserPolicy` block, run as written, shows it to admins only with all rows counted); `test/installer.test.ts` (no model/widget in the example, next-step message, `app/policies/*` never touched on install or uninstall, full uninstall, kept files and warning, CRLF, 0.1.0 files).
- README: `node strut add dashboards` (`install:dashboards` from framework 0.5); "not published" gone; sidebar entry and `/dashboards/<name>` screen wait for RFC-0016 (J-12).
- Note: `users` is an internal table in framework 0.4 (no generated CRUD API), so the README says a `UserPolicy` rule applies to the app's own `authorize()`/`allows()` calls and any users API or screen the app adds.
- Patch changeset `.changeset/dashboards-example-and-remove.md`. Not versioned.
- Gate *(agent-reported)*: 196 tests passed, coverage 97.9 / 93.45 / 100 / 99.18 (stmts / branches / funcs / lines), build OK, in each of 3 consecutive `npm run ci` runs (exit 0), after the rework.
- Next: coordinator re-runs the gate, versions 0.1.1, merges the PR.

## Done

- Scaffold from strutvane-tooling `main` (library profile, copied verbatim): `.claude/`, `.github/` (workflows + scripts), `.editorconfig`, `.gitattributes`, `.gitignore`, `.npmrc`, `biome.base.json`, `tsconfig.base.json`, `vitest.shared.ts`, `vitest.perf.config.ts`, `RELEASE-READINESS.md` (create-once).
- `package.json`: peer + dev `@strutvane/framework` (`^0.4.0` / `0.4.1`), `strutvane` block (`installer`, `commands`, `compat ^0.4.0`), `devEngines` npm ≥ 11.19, exports `.`, `./server`, `./provider`, `./installer`, `./commands`.
- `RFC.md`: 0.1 scope, access model, connections used (only the six), threat model, framework gaps. **Port to the hub `docs/rfcs/` with a number** (coordinator).
- Server slice: definition API (`defineDashboard`, `stat`/`trend`/`table`, `count`/`sum`/`avg`/`min`/`max`, typed column names), schema resolution (no ids/tenant/hidden/secret columns), aggregate engine through the query builder (COUNT push-down, bounded rows otherwise, exact decimals, UTC buckets), period comparison, three gated GET endpoints, per-actor cache keys, rate/concurrency/time limits, RFC 9457 problems from a catalog, provider (config checks, `http.onRequest` `dashboards.serve`, sidebar entries, `DashboardsToken`), installer (`install:dashboards`), generator (`make:dashboard`).
- Tests: real node:sqlite and PGlite (no SQL mocks), attack-style (tenant isolation on both engines, authorization bypass, injection, DoS), type-level misuse (`test/types.test-d.ts`).
- README, CLAUDE.md, TRADEMARKS.md, changeset (`minor` → 0.1.0).
- Review round 1 (coordinator's independent review, 2026-12-08), all items addressed:
  - widgets are authorized by the model's **class policy** (`PolicyRegistryToken`; admins only without one) AND the PermissionProvider: `viewAny`, list scope ANDed into every query, readable fields covering every column, per-row `view` (`src/server/policy.ts`); no registry → every widget hidden;
  - default resource = the framework's permission name (`Invoice` → `invoice`); models must be named classes;
  - an empty `filterableFields` set adds no field rules (RFC open question 5, for auth);
  - limiter: per-request time budget (access + cache + compute), client aborts honoured, slots freed at the time limit, queued waiters leave on deadline/abort, 2 computations per actor, coalescing by cache key;
  - every endpoint rate-limited (hook-served paths skip `throttle:api`); decisions memoised per request;
  - hidden widget = 404 like a missing one, before the period is read;
  - cache key includes the whole actor; cache read/written in the tenant scope;
  - `path` needs a `_`-prefixed last segment, no reserved prefix, no overlap with `uiPath`;
  - `make:dashboard` refuses reserved words, `index`, `dashboards` and camel-case collisions.

## Results

*(agent-reported, 2026-12-08, Windows, Node 24, npm 11.19.0, framework 0.4.1)*

- After review round 1: `npm run ci` **green** (exit 0): Biome clean; tsc clean; Vitest **10 files, 188 tests passed**, type tests no errors; coverage statements 97.92 / branches 93.55 / functions 100 / lines 99.16; tsdown build complete. `check-code-rules.mjs` and `check-deps.mjs` pass.
- Before the review (commit 3b8f284): **2 runs in a row green**, 9 files, 151 tests.
- `.github/scripts/check-code-rules.mjs` and `check-deps.mjs`: pass.
- Real engines: engine tests run on node:sqlite and PGlite; tenant-isolation tests on both.
- Not run here: the CI matrix (Linux/macOS), tests 3x, `npm audit`, TruffleHog, publint/attw (the synced CI does these on the PR).
- Failures met and fixed during the session: Biome (optional chaining in tests, a precision-losing literal, a stale suppression); `@ts-expect-error` placement after Biome reflowed objects; a provider boot error is wrapped in the framework's `ProviderError` (test asserts the message).

## Half-done / not done

- Branch pushed to `origin`; no PR yet (the coordinator opens it). The GitHub repo `main` only has README + LICENSE.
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
8. `@strutvane/ui` has no dashboard screen yet.
9. `listScope` / `readableFieldsFor` are not exported (re-stated in `src/server/policy.ts`).
10. The builder takes no `AbortSignal` (a sent query runs to completion; the slot is freed anyway).
11. Hook-served endpoints skip route middleware (`throttle:api`), so add-ons re-implement rate limits.

## Known follow-ups / review notes

- `toProblem` logs only the error name for unexpected errors (a driver message may quote row values); definition errors keep their message.
- The layout endpoint answers 500 if one widget's columns fail to resolve (boot normally catches this first); could skip and log instead.
- The installer's starter dashboard counts `User`: with the framework's permission names it needs `user.viewAny` (excluded from auth's wildcard grants), so by default only roles granted it explicitly (or admins through the policy) see that widget. Intended; worth a line in the docs site.
- Models with a record-reading `view` read rows for counts too (bounded by `maxRows`); RFC open question 4.
- Later scope (RFC "Later"): per-user layouts, filters, digests, time zones, more widget kinds.

## How to verify

```bash
cd packages/_work/dashboards   # or a clone of strutvane-dashboards on this branch
npm ci
npm run ci        # Biome → tsc → Vitest + coverage (90/90/85/90) → tsdown; no Docker
node .github/scripts/check-code-rules.mjs && node .github/scripts/check-deps.mjs
```
