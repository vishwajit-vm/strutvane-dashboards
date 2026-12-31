# NEXT.md: `@strutvane/dashboards` (active branch: `feat/sql-aggregates`, minor)

Newest branch first. Older sections below are history of earlier branches (0.1.0 → 0.2.0).

## `feat/sql-aggregates` (2026-12-29, agent for the account A coordinator): SQL aggregates (RFC-0014), not merged

- **Done:**
  - `src/server/engine.ts`: every widget is one framework `aggregate()` statement per window.
    - stat: ungrouped;
    - trend: grouped by `bucket(dateField, interval, { timeZone: 'UTC' })`; `hour` on a DATE column asks `day`, because the framework refuses `hour` there and every row is at midnight;
    - table: grouped by its column, with all groups fetched (≤ `maxGroups`) and ranked in JS, so `compareKeys` tie-breaks and averages are unchanged.
  - Per-group partials (rows, `count(field)`, `sum`, `min`, `max`) go through `Accumulator.fromPartial`, and `merge()` folds two database groups that read as one key. `avg` is computed from the exact sum and the count; the framework's own avg has another scale.
  - Rows are still read (≤ `maxRows`) in three cases:
    - a record-reading policy `view`;
    - a string table on MySQL/MariaDB, where collation would merge values (`groupsByCollation`);
    - `not_aggregatable`, a decimal of precision > 15 on SQLite.
  - The signal is passed to `withSignal()`.
  - `maxGroups` added to the handler, provider config (1..1,000,000) and installer template. `aggregate_too_many_groups` → `payload_too_large` 422, with the catalog message saying "too many groups or records".
  - The peer was already `^0.5.0`, so no bump.
- **Tests:**
  - `test/support/legacy-engine.ts`: the 0.2 engine, verbatim.
  - `test/server/equivalence.test.ts`: old vs new on node:sqlite and PGlite.
    - Every fn over decimal/integer/double; stats ± period/compare; trends hour/day/week/month on DATE and TIMESTAMP; tables over 6 group kinds × 3 limits.
    - Run with and without a policy filter, with a `view` (row path, `aggregate` never called) and with a forced `not_aggregatable` fallback, plus a guard that the SQL path ran.
  - `test/server/sql-path.test.ts`: the signal reaches the builder (an aborted signal whose own `throwIfAborted` is silenced still gives `QueryAbortedError`); `groupsByCollation`; `fromPartial`/`merge`; refusal of a bad format.
  - `test/integration/posts.test.ts`: SQL vs legacy on MySQL 8.4 / PostgreSQL 18.
  - engine/security tests moved from `maxRows` to `maxGroups`.
- **Follow-ups (framework):**
  - a run-time-name entry for `aggregate()` (RFC-0014 §1; one documented type widening in `aggregateRows`);
  - collation-free string group keys on MySQL/MariaDB;
  - named time zones;
  - the exact `Accumulator` is duplicated with `@strutvane/charts` and belongs in the framework.
- **How to verify:** `npm ci`, `npm run ci`; `npm run test:integration` (Docker).

## `feat/print-team-grants` (2026-12-23): print the team-role grants (vishwajit-vm/strutvane-auth#29)

- **Done:** `node strut install:dashboards` prints, after the next steps, the permission rule
  (`dashboards.<name>`, `<resource>.viewAny`), a `config/auth.ts` team-role line for the guide's
  `content` dashboard on Post (`owner: { scope: 'tenant', permissions: ['*', 'dashboards.content',
  'post.viewAny'] }`) and a warning to grant team roles only team-data widgets; `make:dashboard
  <name>` prints the line with its own `dashboards.<name>`. Sentences in the catalog
  (`dashboards.install.*`, `dashboards.make.team_roles`); line built in `src/install/grants.ts`.
  `dashboardPermissions` (server, exported), `viewAnyPermission` and `dashboardPermissionFor`
  (`src/shared/permissions.ts`) are the one source for the handler, the starter and the printed
  names.
- **Not done:** whether `*` should cover these is the lead's decision (auth#29); auth unchanged.
- **Tests:** `test/grants.test.ts` (handler asks exactly `dashboardPermissions()`, printed text
  exact); `test/installer.test.ts` now expects NEXT_STEPS second to last.
- **How to verify:** `npm ci`, `npm run ci`.

## `fix/0.2.1-widget-isolation` (2026-12-15 → 2026-12-19, agents for the account A coordinator): patch 0.2.1, PR #12, not merged

The lead's report: one invalid widget crashed the app at boot; a lazily failing widget took the
whole layout down (500); `table` accepted unique columns (`groupBy: 'email'` = a PII listing).
Scope widened on 2026-12-19: parity with `@strutvane/charts` 0.1.2 (`src/server/columns.ts`,
`handler.ts`, `metric.ts` there).

- **Done (first agent, up to faf1b11):**
  - invalid widget (schema-dependent) switched off at boot: absent from the layout, 404 like a
    missing widget, `dashboards.widget_invalid` logged once with `definedAt` (captured stack in
    `stat`/`trend`/`table`), framed stderr report in `APP_ENV=local` (`src/server/report.ts`, in
    `strutvane.allowConsole`); duplicate dashboard names both switched off (provider and handler);
  - `groupBy` refuses unique columns (framework metadata, single-column unique index, per tenant)
    and doubles; long text refused with its reason (never for hidden/secret columns);
  - column parity with the framework: metadata-hidden columns dropped, wider secret-name regex,
    internal tables refused (`metadata().internal`, which already covers the framework's
    `INTERNAL_TABLES` list and every `team_*` table) except `users`;
  - resolved widgets re-checked when the schema is registered again; shape mistakes still throw
    at definition (like charts);
  - `make:dashboard` stub and index guide show a working table (`test/content-stub.test.ts`);
  - tests `test/server/{isolation,posts,hardening}.test.ts`, provider and v2-Application boot
    tests, `test/integration/posts.test.ts` (MySQL 8.4 + PostgreSQL 18);
  - README, changeset, `changeset version` → 0.2.1.
- **Done (second agent, 2026-12-19, charts 0.1.2 parity):**
  - bf7129c: in the handler, a widget that fails its check **for any reason** (definition
    mistake, or its table missing from the schema) is switched off: 404 exactly like an unknown
    widget (was 500 for a missing table, which told a real name from a typo); logged **once per
    schema** (`widget_invalid` / `widget_failed`, a `WeakMap` keyed by `Model.info()` through
    `widgetSchemaToken` in `define.ts`), not re-checked per request, re-checked on a new schema.
    A policy that throws still leaves the widget out of the layout and answers 500 for its data
    (authorization failure, fail closed; same as charts).
  - bf7129c: `TableData.openKeys?: true` for a string `groupBy`, or related ids that aren't whole
    numbers/UUIDs (`hasOpenKeys` in `engine.ts`, mirrors charts); cache key gets a generation
    (`dashboards:v1:g2:…`) so 0.2.0 entries without the marker are never served.
  - fd67911: test that internal-by-name tables (`personal_access_tokens`, a `team_projects`
    table not on the list) are refused and switched off in the handler.
  - tests: signed out, every URL (existing, invalid, failed, unknown widget, unknown dashboard,
    layout) answers the same 401; once-per-schema logging; `openKeys` on sqlite + PGlite (engine
    and `__proto__` hardening tests) and in the shared posts check (also run on MySQL/PostgreSQL
    by `npm run test:integration`).
  - 00179c5: README ("When a widget is wrong", `openKeys` under Endpoints) and the 0.2.1
    CHANGELOG entry edited in place (the branch is already versioned 0.2.1; a new changeset would
    have made it 0.2.2).
- **Done (second agent, 2026-12-19, after the coordinator's security review of 24d0113: no
  critical/high; five items, each with a regression test, version stays 0.2.1, CHANGELOG entry
  edited in place):**
  1. 22601c4 (medium-low): a PermissionProvider's readable-field set is read strictly: an empty
     set means nothing readable (it was "no field rules"), anything but a set reads as empty.
     `test/server/policy.test.ts`. RFC.md open question 5 answered. Charts is not affected:
     its `src/server/fields.ts:40-49` (`readableFields`) and `:59-66` (`narrowMetric`) are
     already strict.
  2. 9cff238 (low): cache keys hold a fingerprint of the resolved definition (table, resource,
     kind, fn, field, dateField, groupBy, interval, limit, compare, periods) and a content hash of
     the table's schema facts (per resolved widget, so once per schema; content, not object
     identity, so processes sharing a store agree). `test/server/handler.test.ts`.
  3. d7715e6 (low): numeric `groupBy` sets `openKeys` when a shown key fails
     `/^-?\d+(\.\d+)?$/`. Finding while testing: framework 0.5 already refuses text read from
     INTEGER and DECIMAL columns on SQLite (TypeError → widget 500), so the marker is defence in
     depth; the test proves both.
  4. 68584b3 (low): `users` only when it has a tenant column or tenancy is off; the skeleton's
     global `users` under tenancy is switched off, and so is an unknown tenancy (handler built
     without `tenancy`: fail closed). Provider: `DatabaseManagerToken.tenantColumn()`, else
     `config('tenancy').enabled`, else off. New public options: `createDashboardsHandler({
     tenancy })`, `resolveWidget(widget, { tenancy })` (`ResolveOptions` exported).
     `two_factor_*` and `current_team_id` never usable (any table). In a request without a
     tenant, widgets on tenant tables are left out of the layout (data still 403). README "A
     dashboard on users". `test/users.test.ts`.
  5. ef7614c (info): `tenancy_refused` / `widget_failed` from `toProblem` are throttled (once a
     minute per error name, the layout's throttle shared via `createLogThrottle`).
- **Done (second agent, 2026-12-19/20, after the follow-up review: all five fixes confirmed;
  four more, version stays 0.2.1, CHANGELOG entry edited in place):**
  - e4654d6 L1: request-time guard in the handler (`guardShared`), independent of how tenancy
    was detected: a request with a tenant and a shared `users` (`sharedTableProblem(model, true)`)
    → 404, left out of the layout, `widget_invalid` logged once per widget. Test in
    `test/users.test.ts` (handler told `tenancy: false`, request with a tenant).
  - e4654d6 L2: `toProblem` moved into the handler; throttle keys and log fields carry dashboard,
    widget (names that exist only) and error, plus the actor key for `tenancy_refused`; the next
    logged line has `suppressed: n`; `TenantScopeMissingError` is never throttled; at most 1000
    keys per throttle (oldest dropped). Tests in `test/server/handler.test.ts`.
  - e4654d6 I1: `createLogThrottle` uses `performance.now()`; a negative difference logs at once
    (unit test with an injected clock).
  - b7615f5 I2: `test/screens.test.ts` boots a real v2 Application with tenancy on via
    `config('tenancy')` and via `configureOrm` in a provider's `register()`: `tenantColumn()` is
    `'team_id'` and the `users` widget is switched off; a control with tenancy off keeps it.
  - Existing `test/users.test.ts` cases now send no tenant where they model a single-tenant app.
  - Results (2026-12-20, at b7615f5, Windows, *agent-reported*, run once): `npm ci` then
    `npm run ci` via the slot runner: exit 0, **18 files, 272 passed**, type errors none,
    coverage 98 / 93.75 / 99.58 / 99.01, build OK (`_test-logs/dash021-gate-3.log`);
    `npm run test:integration` (`dash021`): exit 0, 2 passed, Docker clean
    (`dash021-integration-3.log`).
- **Decision to confirm (the lead):** dashboards still reads `users` (internal in the framework)
  through the app's `UserPolicy`, as the 0.1.1 README guides; charts refuses it. Kept (now only
  with tenancy off or a tenant-scoped `users`), because refusing it in a patch would switch off
  existing users widgets in single-tenant apps. See PR #12.
- **Not done / known limits:** a composite unique index such as `(email, deleted_at)` is not
  detected (the framework's public metadata reports single-column uniqueness only); dashboards
  has no privacy floor like charts' `minGroupSize` (string groups name every value the actor may
  read); the `security-reviewer` / `strutvane-ecosystem-guardian` agents were not run on this diff.
- **Results (2026-12-19, at 00179c5, Windows, *agent-reported*, run once):** `npm ci` then
  `npm run ci` through the slot runner: exit 0, **17 files, 255 passed**, type errors none,
  coverage 98.1 / 94.06 / 99.56 / 99.12, build OK (log
  `packages/_work/_test-logs/dash021-gate.log`). `npm run test:integration` with
  `DASHBOARDS_IT_PREFIX=dash021`: exit 0, 1 file, 2 passed (MySQL 8.4 + PostgreSQL 18); no
  containers or volumes left (log `dash021-integration.log`). The coordinator runs the gate 3x.
- **Results after the review fixes (2026-12-19, at ef7614c, Windows, *agent-reported*, run
  once):** `npm ci` then `npm run ci` through the slot runner: exit 0, **18 files, 266 passed**,
  type errors none, coverage 98.16 / 94.22 / 99.58 / 99.15, build OK (log
  `_test-logs/dash021-gate-2.log`). `npm run test:integration` (`DASHBOARDS_IT_PREFIX=dash021`):
  exit 0, 2 passed on MySQL 8.4 + PostgreSQL 18, nothing left in Docker (log
  `dash021-integration-2.log`).
- **Next:** coordinator gate 3x → GitHub CI on PR #12 → the lead decides on `users` → merge
  (release-enabled `main`: stages 0.2.1) → the lead approves on npm → GitHub Release v0.2.1.
- **How to verify:** `npm ci`, `npm run ci`, `npm run test:integration` (Docker;
  `DASHBOARDS_IT_PREFIX` names the containers).

## `feat/admin-screens`: release-prepared as 0.2.0 (2026-12-13, agent for the account A coordinator)

- `origin/main` already contained. Framework 0.5.0 is on npm: `npm install` refreshed the lockfile from the registry
  (0 `file:` entries; peer `^0.5.0`, dev `0.5.0`, `strutvane.compat` `^0.5.0` were already set).
- Gate (Windows, Node 24.21): 3x in a row green, 223 passed each (coverage 97.96 / 93.74 / 99.52 / 99.21).
- `changeset version` → 0.2.0 (minor: admin screens; patch: prototype-named parameters → 422); lockfile root lines 3/9
  bumped; the CHANGELOG line about a framework without the screen registry dropped (the peer no longer allows one).
- README (coordinator's audit): package row, install with framework 0.5, the "older framework" note dropped, "Limits"
  now says framework 0.5 has SQL `sum`/`avg`/`min`/`max`/`aggregate()` and dashboards doesn't use them yet.
  CLAUDE.md status and the `policy.ts` comment updated. Gate green again after versioning.
- PR to `main` opened, not merged: the coordinator verifies and merges; the lead approves the staged release.
- Next (separate change): move the engine onto the framework's SQL aggregates (RFC-0014).

## `feat/admin-screens` (2026-12-13, agent for the account A coordinator): RFC-0016 step 4, not merged

Branch from `origin/main` 8b76683 (0.1.1). **RFC-0016 is accepted** (decision #148). Built and tested against the framework
tarball `packages/_work/_tarballs/strutvane-framework-0.5.0-pre.tgz` (`npm install --no-save`; it says 0.4.2).
package.json: peer `^0.5.0`, dev `0.5.0`, `strutvane.compat` `^0.5.0`; **lockfile untouched**, so `npm ci` and GitHub
CI fail until framework 0.5.0 is on npm (expected). No PR, no merge, no `changeset version`.

### Done (RFC-0016 §4.2)
- **Screens** `src/screens.ts`: one `widget-grid` screen per dashboard, `audience: 'any'`, `permission` = the
  dashboard's; id `dashboards.<name>`, path `<uiPath>/<name>`, layout `{path}/<name>`, refresh = `cacheTtl` (≥ 30;
  60 when caching is off), nav `{ group, icon, order }` unless `navigation: false`.
- **Labels** are catalog keys with the definition's text as fallback: `dashboards.dashboard.<name>.title` /
  `.description`; group `dashboards.nav.group` ("Dashboards", in `DASHBOARDS_MESSAGES_EN`) or
  `dashboards.nav.configured_group` with `navigationGroup` as fallback. Fallbacks clipped to the framework caps
  (80/200/40, "…"). The provider adds the catalog with `app.addMessages` when the app has it (structural check: the
  provider is a core `defineProvider`).
- **Provider** `boot()` (only while `enabled`): registers the screens through `ScreenRegistryToken`; **falls back to
  the 0.1 `app.navigation` entries only when the token is missing** (older framework).
- **`display`** on `WidgetSummary` (`stat`/`line`/`bar`/`table`, additive, wire version 1) and `chart: 'line' | 'bar'`
  on `trend` (default line; anything else is a definition error).
- **Formats agreed with ui** (ui NEXT.md deviation 4): `currency` = 2 decimals, no symbol; `percent` = a ratio
  (0.25 → 25 %). Documented on `ValueFormat` and in the README; no data change needed.
- `path`/`uiPath` with `//` refused at boot (the framework would refuse the endpoint/path anyway).
- The installer is untouched: it still never edits app policies (0.1.1 rule).
- Tests: `test/screens.test.ts` (22, real v2 `Application` and its manifest: the RFC entries sorted; per actor: admin,
  tenant member with/without the grant, member without, guest, no PermissionProvider, a throwing provider; enabled
  false / no dashboards → no screens and no navigation; `register()` touches nothing; frozen after boot; settings;
  `//` refused; refresh; per-request locale translation (de); clipping; bad icon dropped + warning; GET route conflict
  → `screen_path_conflict`, fixed by `uiPath`; name > 53 chars → boot error; `display`/`chart`), the existing
  fallback test (core `createApp`, no registry → navigation entries), handler layout test (`display`), type test.
- README "The screens", formats, chart; minor changeset `.changeset/admin-screens.md`.

### Deviations
1. Every label has a fallback (the app's own text), so the boot never depends on the catalog being registered.
2. An icon that isn't `^[a-z0-9-]{1,40}$` is left out with a warning (0.1 accepted any text up to 64).
3. A dashboard name longer than 53 characters stops the boot (screen ids are at most 64) with a fix message.
4. Refresh follows `cacheTtl` instead of a fixed 60 s.

### Left for the release
- Framework 0.5.0 on npm → `npm install` (lockfile) → gate 3x → PR → `changeset version` (0.2.0).
- `security-reviewer` / `strutvane-ecosystem-guardian` were not run on this diff by this agent.
- The engine can move to framework 0.5 SQL aggregates (RFC-0014) in a later change.
- e2e with ui `feat/admin-screens` in a real browser.

### Gate
`npm.cmd run ci` with the tarball installed (after `npm ci` + `npm install --no-save <tarball>`), 3 runs in a row,
2026-12-13 02:59–03:00 IST, logs `packages/_work/_test-logs/dashboards-screens-1213-gate{1,2,3}.log`, *agent-reported*:
each exit 0, **12 files, 219 passed**, type errors none, coverage 97.96 / 93.83 / 99.52 / 99.21, build OK. Baseline
on 0.1.1 with the tarball: 11 files, 196 passed.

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
