# RFC-NNNN: `@strutvane/dashboards`: declared admin dashboards computed on the server
- Status: Draft (to be ported to the hub `docs/rfcs/` by the coordinator; number to assign)
- Created: 2026-12-08
- Affects: new add-on `@strutvane/dashboards`; integration map (docs/17) rows for its token and hook; `@strutvane/ui` (a future dashboard screen reads the JSON below)
- Source: delivery plan `docs/21-delivery-plan.md` §4.3 ("dashboards: home page and per-user dashboards", 7 h), package checklist item 17

## Summary

An app declares dashboards in `app/dashboards/*.ts` as code: a name, a permission and a list of widgets. Each widget names a model, an aggregate (`count`, `sum`, `avg`, `min`, `max`) and, by kind, a date column and its allowed periods (`stat`, with an optional comparison to the previous period), a bucket interval (`trend`), or a group column and a limit (`table`, top N). The server computes widgets through the framework's query builder, so the tenant scope, soft deletes, global scopes and the actor's `viewAny` row filter apply exactly as on the list screens. Three read-only JSON endpoints serve the list, the layout and each widget's data; the sidebar gets one entry per dashboard.

```ts
// app/dashboards/sales.ts
import { count, defineDashboard, stat, sum, table, trend } from '@strutvane/dashboards/server'
import { Invoice } from '../models/invoice.ts'

export const sales = defineDashboard({
  name: 'sales',
  label: 'Sales',
  permission: 'dashboards.sales',
  widgets: [
    stat({ name: 'revenue', label: 'Revenue', model: Invoice, aggregate: sum('total'),
      dateField: 'issued_on', periods: ['30d', '7d'], compare: true, format: 'currency' }),
    trend({ name: 'per_day', label: 'Invoices per day', model: Invoice, aggregate: count(),
      dateField: 'issued_on', interval: 'day', periods: ['30d', '90d'] }),
    table({ name: 'by_status', label: 'By status', model: Invoice, aggregate: count(),
      groupBy: 'status', limit: 5 }),
  ],
})
```

## Motivation

Every B2B admin needs a home page of numbers (Filament widgets, Nova metrics). Writing them by hand repeats the same three mistakes: a raw `SUM` that forgets the tenant, a count that ignores the user's row-level permissions, and an endpoint that lets the client choose columns or date ranges. Dashboards make the safe path the only path: the client picks a dashboard, a widget and one declared period, nothing else.

**Why a package and not a plugin or part of charts?** `@strutvane/charts` answers "draw one metric with free grouping"; dashboards answer "which numbers does this role see on its home page, and how do they compare with last period". Dashboards add the page model (permissioned dashboards, layout, sidebar entries), period comparison and top-N tables, and they must not import charts (add-ons never import each other). The overlapping safety rules (usable columns, exact decimals, installer text patches) are copied, and both should move to the framework (see "Framework gaps").

## Design

### 0.1 scope

- **Definition API** (`@strutvane/dashboards/server`): `defineDashboard`, widget builders `stat`, `trend`, `table`, aggregate helpers `count()`, `sum(c)`, `avg(c)`, `min(c)`, `max(c)`. Column names are typed from the generated model types (`ColumnsOf<typeof Invoice>`), so a typo fails to compile; untyped models accept any string and are checked at boot.
- **Checks at definition** (import time): names, labels, permission shape, periods (`<n><h|d|w|m|y>`, at most ten years, at most 12 per widget), a trend's bucket count (at most 400), limits (top N 1–100, 50 widgets per dashboard).
- **Checks at resolution** (boot, or first use when the schema registers later): every column exists and has the right role (numeric for sum/avg/min/max; DATE or TIMESTAMP for periods and trends; enum, boolean, foreign id, number or short string for groups). Primary keys, tenant columns, `deleted_at`, hidden and secret columns and secret-looking names (`*_token`, `password`, …) are never usable.
- **Engine** (`server/engine.ts`): every read is `Model.query()` + `wherePolicy(viewAnyFilter, { actor })` + `filter(dateField, 'gte'|'lt', bound)`. Since 0.3 (framework 0.5 `aggregate()`, RFC-0014) every widget is one statement per window: plain counts `count()`, other stats an ungrouped `aggregate()`, trends grouped by `bucket(dateField, interval)`, tables grouped by their column (all groups, at most `maxGroups`, default 10,000, then ranked in the server; above it a 422, never a silent truncation). Per-group partials (rows, non-NULL values, the exact sum, min or max) go through the same exact accumulator as rows did. Rows are still read (bounded by `maxRows`, default 20,000) for a record-reading `view`, a string table on MySQL/MariaDB (collation would merge values) and a sum the framework refuses (`not_aggregatable`). Tested against the 0.2 row engine on SQLite, PostgreSQL (PGlite) and, in the integration suite, MySQL 8.4 and PostgreSQL 18.
- **Periods**: stats use rolling windows `[now − period, now)` and the previous window of equal length; DATE columns round bounds up to whole days (30 days = the 30 days ending today). Trends cover whole buckets ending with the current one (`30d` by day = 30 buckets, today included). Weeks start on Monday. UTC only in 0.1.
- **Endpoints** (default base `/api/_dashboards`, GET only):
  - `GET {base}` → `{ version: 1, dashboards: [{ name, label, description, icon, order }] }`
  - `GET {base}/{dashboard}` → `{ version, dashboard, widgets: [{ name, kind, label, span, fn, periods, interval, format, href }] }`
  - `GET {base}/{dashboard}/widgets/{widget}?period=30d` → `stat` `{ value, previous, previousWindow, change }`, `trend` `{ interval, points: [{ start, value }] }`, `table` `{ groupBy, rows: [{ key, value }], truncated }`, each with `window`, `period`, `fn`, `computedAt`.
  Widgets are fetched one by one: each is cached and rate-limited on its own, and one slow or forbidden widget never blanks the page.
- **Caching**: per widget, TTL from config (default 60 s), in the app's framework cache store, keyed by a SHA-256 of tenant, actor type and id, the exact row filter, dashboard, widget and period. HTTP responses are `Cache-Control: private, no-store`.
- **Limits**: per-actor rate limit (default 120 widget requests/minute), at most 4 computations at once with a bounded queue (503 beyond it), and a 10 s time limit (503).
- **Provider** (`@strutvane/dashboards/provider`): dashboards from the factory option or the `DashboardsToken`; `config/dashboards.ts` (unknown or invalid settings fail the boot); one sidebar entry per dashboard (`app.navigation`, permission = the dashboard's).
- **Installer** (`node strut install:dashboards`, package.json `strutvane.installer`): config file, config index key, `.env`/`.env.example` `DASHBOARDS_CACHE_TTL`, `app/dashboards/index.ts` (an example on `User` when present), the provider file, registration in `bootstrap/providers.ts`. Idempotent; uninstall reverses the edits and keeps the app's files.
- **Generator** (`node strut make:dashboard <name>`, package.json `strutvane.commands`): writes `app/dashboards/<name>.ts` and lists it in the index; never overwrites (exit 4).
- **Errors**: RFC 9457 problems with lowercase snake_case codes (`not_found`, `forbidden`, `unauthenticated`, `validation_failed`, `method_not_allowed`, `payload_too_large`, `rate_limited`, `service_unavailable`, `internal_error`) and issues (`unknown_parameter`, `repeated_parameter`, `period_not_allowed`); every message from the `dashboards.*` catalog, translatable by passing a partial catalog.

### Access (deny by default)

1. No actor → 401 on every endpoint, before any permission call.
2. The dashboard's `permission` via `PermissionProvider.can(actor, permission)`. Without it the dashboard is absent from the list and its URLs answer 404, the same answer as an unknown name (no enumeration). There are no public dashboards.
3. Each widget's model, by **both** authorities; either one refusing hides the widget (absent from the layout, 404 for data, the same answer as an unknown widget, given before the query is read):
   - **the model's class policy**, exactly as the framework's CRUD API (`ResourceController`) authorizes the model's list, resolved through `PolicyRegistryToken` (explicit, then discovered in `app/policies`; a model without one is admins only, like a generated controller): `viewAny` must be allowed; the list scope (`before` → `viewScope` → a record-less `view`) is ANDed into every query; the policy's readable fields must include every column the widget reads (aggregate field, group-by column, date column); a `view(user, record)` that reads the record is asked per row wherever rows are read, and such a model's counts read rows too (bounded by `maxRows`) so they honour it. A malformed policy answer fails closed (500, logged);
   - **the PermissionProvider**: `can(<resource>.viewAny)` or a `viewAny` row filter that isn't FALSE, that filter ANDed in too. When it implements `filterableFields`, every column the widget reads must be in the set it returns for the resource; an empty set means "nothing readable" (since 0.2.1, open question 5).
   - `<resource>` defaults to the framework's permission name for the model, the class name in lowerCamel (`Invoice` → `invoice`), so grants and exclusions written for the CRUD API (for example `@strutvane/auth`'s wildcard exclusions for identity models) apply unchanged. A model must be a named class (`class Invoice extends Model('invoices') {}`).
4. No `PermissionProvider` bound → every check denies (in every environment), with a boot warning. No policy registry bound → every widget is hidden, with a boot warning.
5. The endpoints are answered from the `http.onRequest` hook, **before route middleware**, so the app's `throttle:api` doesn't apply. Every endpoint (list, layout, data) counts against this package's per-actor rate limit, every request runs within the time budget (access checks and cache included), and permission and policy decisions are memoised within one request.
6. `path` must be a dedicated prefix: its last segment starts with `_`, and it may not be (or contain) a reserved prefix such as `/api`, `/api/v1` or `/auth`, nor overlap `uiPath`.

### Connections used (integration map §2; no new mechanism)

| # | Mechanism | Use |
|---|---|---|
| 1 | Contracts | `Actor`, `PermissionProvider`, `QueryFilter`, `Problem`, `HttpRequestHookPayload`, `Logger` |
| 2 | Container tokens | `PermissionProviderToken`, `PolicyRegistryToken`, `LoggerToken`, `CacheManagerToken`, `HooksToken` (consumed); `DashboardsToken` (provided, app-bound) |
| 3 | Hooks | `http.onRequest`, handler `dashboards.serve`, after `auth.identity` |
| 5 | package.json contributions | `strutvane.installer` (`install:dashboards`), `strutvane.commands` (`make:dashboard`) |
| 6 | HTTP + manifest | the three JSON endpoints; `app.navigation` entries for the sidebar |

Docs/17 needs two rows: `DashboardsToken` (provided by the app, used by dashboards) and `http.onRequest` → `dashboards.serve`.

### Threat model

| Threat | Mitigation | Tests |
|---|---|---|
| **Cross-tenant leakage** through an aggregate | Every read goes through the builder inside `runWithTenant(request tenant)`; the ORM refuses tenant tables without a tenant (answered 403, never "all tenants"); PostgreSQL RLS is the second layer; the tenant column can never be grouped; cache keys include the tenant and the whole actor (so actor-referencing filters are keyed by their bound values), and the cache is read and written inside the tenant scope | `security.test.ts` "tenant isolation" on SQLite and PGlite: every widget kind, cache per tenant, missing and malformed tenant ids |
| **Authorization bypass via aggregates** (counting rows the actor can't list; inferring a field the actor can't read through `sum`/`min`/grouping) | The class policy (as the CRUD API) AND the PermissionProvider: `viewAny`, list scope and provider filter ANDed with `wherePolicy`, per-row `view`, readable fields from both; resource names match the framework's; hidden/secret columns refused at resolution; dashboard permission required; hidden widgets answer like missing ones | `policy.test.ts` (both engines), `security.test.ts` "authorization" |
| **Injection through parameters or paths** | The only parameter is `period`, matched exactly against the declared list; every other parameter is a 422; path segments must match `[a-z][a-z0-9_-]*` and are looked up in a `Map`; no SQL is ever built from strings here (bounds are bound values through `filter()`) | `security.test.ts` "injection" (SQL-looking periods, client-chosen columns/filters, encoded and prototype paths, parameter floods, huge parameter names) |
| **Expensive queries / DoS** | Periods ≤ 10 years, ≤ 400 buckets, `maxRows` cap with 422; per-actor rate limit on every endpoint (429 + `Retry-After`); a time budget per request covering access checks, cache and computation (503), honouring client disconnects; a concurrency limit whose slots are freed at the time limit and whose queued waiters leave on deadline or abort (503); at most 2 computations per actor (429); identical requests coalesced; per-request memoised decisions; result cache | `security.test.ts` "expensive queries", `engine.test.ts` row cap |
| **Information leaks in errors** | Problems carry codes and catalog messages only; 404 for forbidden dashboards; echoed parameter names truncated to 40 characters; issues capped at 10; unexpected errors logged, answered 500 | `handler.test.ts`, `security.test.ts` |
| **A broken permission store or cache** | A throwing PermissionProvider → 500 (fail closed); a failing cache is logged and bypassed | `security.test.ts`, `handler.test.ts` |

### Framework gaps (found while building 0.1)

1. ~~No aggregate push-down in the query builder.~~ Closed by framework 0.5 `aggregate()` (RFC-0014), used since dashboards 0.3. What remains: a run-time-name entry for `aggregate()` (RFC-0014 §1 `Model.column()`; the engine widens the builder's compile-time types in one place), collation-free string group keys on MySQL/MariaDB, and named time zones (RFC-0014 open question 1).
2. **No column list on the builder** (`select`): row strategies fetch whole rows; only the needed attributes are read, but the database still sends all columns.
3. **No shared "usable columns for aggregation" helper**: dashboards and charts each carry a copy of the rule (`server/columns.ts`).
4. **No devkit helpers for the two installer text patches** (`bootstrap/providers.ts`, `config/index.ts`); copied from charts.
5. **No shared (cross-process) rate limiter** for add-ons; limits are per process.
6. **No manifest contribution point**: add-ons can't add their endpoints or screens to `/.well-known/strutvane.json`, so the UI learns about dashboards from the sidebar entry and `GET {base}`.
7. **`@strutvane/ui` has no dashboard screen yet**: the sidebar links to `/dashboards/<name>`, which the UI must render from the JSON above (a ui RFC).
8. **Core `Provider.boot(app)` receives the core `Application`**, which has no `navigation`; the provider adds sidebar entries only when the app object has one (the full framework `Application` does), found by a structural check.
9. **`listScope` and `readableFieldsFor` are not exported** (framework 0.4.1 exports `PolicyRegistry`, `allows` and `hasAdminRole`, but not the helpers `ResourceController` uses to turn a policy into list constraints and readable fields). `server/policy.ts` re-states their rules; exporting them (and the generated controllers' admin-only fallback) would let every add-on authorize exactly like the CRUD API without a copy.
10. **The query builder takes no `AbortSignal`**: a computation past its time limit frees its slot and is told to stop before its next query, but a query already sent runs to completion in the database (a statement timeout on the connection is the backstop).
11. **Hook-served endpoints skip route middleware** (`throttle:api`, any app middleware): add-ons serving from `http.onRequest` must re-implement rate limits; a way to run named middleware for hook-served paths would remove that duplication.

## Compatibility & migration

New package; nothing to migrate. Peer `@strutvane/framework ^0.4.0`. The wire format carries `version: 1`.

## Alternatives

- **Free-form query endpoints** (client chooses model, column, function, range): rejected; it turns every dashboard into a reporting API that must re-implement every authorization rule.
- **Raw SQL aggregates with a hand-added tenant condition**: rejected; it bypasses the builder's tenant guard, global scopes and policy compilation (ADR-0007/0008). Wait for builder push-down instead.
- **Depending on `@strutvane/charts`**: not allowed (add-ons never import each other).

## Later (not in 0.1)

Per-user layouts and saved filters, per-user time zones, scheduled digests (mail through the framework's notifications), dashboard-level filters (declared, typed), more widget kinds (goal/progress, list of recent records), a UI screen in `@strutvane/ui`.

## Open questions

1. Should a dashboard also be allowed with `permission: null` for "every signed-in user"? 0.1 says no (deny by default).
2. Should the sidebar entry's `path` come from the UI package's routing instead of `uiPath`?
3. Per-bucket counting threshold (62): keep, or make it configurable?
4. Should a model with a record-reading `view` keep pushing counts down to SQL (trusting `viewScope` to say exactly what `view` says, as the framework requires) instead of reading rows? 0.1 reads rows: correctness over reach.
5. **For `@strutvane/auth`:** what does an empty `filterableFields` set mean? 0.4.1 returns one for resources without an auth `definePolicy`; 0.1 read it as "no field rules from this provider" (the class policy's readable fields still apply). **Answered in 0.2.1:** auth 0.5 returns every readable field for role-only resources (from `.strutvane/resources.json`) and an empty set only when nothing is readable, so dashboards now reads the set strictly, as `@strutvane/charts` does: an empty set hides every widget that reads a column.
