# strutvane-dashboards

**Admin dashboards for Strutvane apps**: declare stat cards (with a comparison to the previous period), trends over time buckets and top-N tables in code; the server computes them from your models, inside the tenant and the user's permissions, and serves them as JSON for `@strutvane/ui` (think Filament widgets or Nova metrics).

| | |
|---|---|
| Package | `@strutvane/dashboards` (0.1, not published yet) |
| Needs | `@strutvane/framework` ^0.4.0 (peer) |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Design | [`RFC.md`](RFC.md) (scope, threat model, framework gaps) |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT |

## Install

```bash
npm install @strutvane/dashboards
node strut install:dashboards
```

The installer writes `config/dashboards.ts`, `app/dashboards/index.ts` (an example on your `User` model), `app/providers/dashboards.provider.ts`, adds `DASHBOARDS_CACHE_TTL` to `.env` and `.env.example`, and registers the provider. Running it twice changes nothing; `node strut remove dashboards` undoes the edits and keeps your files.

## Declare a dashboard

```bash
node strut make:dashboard sales
```

```ts
// app/dashboards/sales.ts
import { count, type Dashboard, defineDashboard, stat, sum, table, trend } from '@strutvane/dashboards/server'
import { Invoice } from '../models/invoice.ts'

export const sales: Dashboard = defineDashboard({
  name: 'sales',
  label: 'Sales',
  permission: 'dashboards.sales', // required: there are no public dashboards
  widgets: [
    stat({
      name: 'revenue', label: 'Revenue', model: Invoice, aggregate: sum('total'),
      dateField: 'issued_on', periods: ['30d', '7d'], compare: true, format: 'currency',
    }),
    trend({
      name: 'per_day', label: 'Invoices per day', model: Invoice, aggregate: count(),
      dateField: 'issued_on', interval: 'day', periods: ['30d', '90d'],
    }),
    table({
      name: 'by_status', label: 'By status', model: Invoice, aggregate: count(),
      groupBy: 'status', limit: 5,
    }),
  ],
})
```

- **Widgets:** `stat` (one number; with `dateField` + `periods` it is a rolling window, and `compare: true` adds the previous window and the relative change), `trend` (per `hour`/`day`/`week`/`month`, every bucket included), `table` (the top `limit` groups of `groupBy`).
- **Aggregates:** `count()`, `sum(col)`, `avg(col)`, `min(col)`, `max(col)`. Sums of integer and decimal columns are exact.
- **Periods:** `<n><h|d|w|m|y>`, e.g. `24h`, `30d`, `12w`, `6m`, `1y` (UTC; weeks start on Monday). The first listed is the default.
- **Typed:** column names come from your generated model types, so `sum('totl')` does not compile. Columns are checked again at boot: hidden and secret columns, ids and tenant columns can never be used.

## Who sees what

1. Signed-out requests get 401.
2. A user sees a dashboard only with its `permission` (others get 404, as if it didn't exist).
3. A user sees a widget only when **both** of these allow it, exactly as for the model's own CRUD API:
   - the model's **policy** (`app/policies/<model>.policy.ts`; a model without one is admins only): `viewAny`, its list scope (`viewScope`) **applied to the numbers**, its readable fields covering every column the widget reads, and a `view(user, record)` asked per row;
   - your **PermissionProvider**: `<model>.viewAny` (the model's permission name, e.g. `invoice.viewAny` for `class Invoice`), whose row filter also applies to the numbers, and its readable fields when it reports some.

   So a widget never counts a row, or sums a field, the user couldn't see through the API. A widget the user may not see is absent from the layout and answers 404, like one that doesn't exist.
4. Every number is computed inside the request's tenant; without a tenant, tenant-scoped widgets answer 403.

Without a PermissionProvider (for example, before `@strutvane/auth` is installed) every dashboard is closed. Models must be named classes (`export class Invoice extends Model('invoices') {}`), because policies and permissions are found by the class name.

**Rate limits:** the endpoints are answered before route middleware runs, so your `throttle:api` does not cover them. Every request (list, layout and widget data) counts against `rateLimit`; each request has `timeoutMs` in total (access checks and cache included); one user may run two computations at once; identical requests share one computation.

## Endpoints

| Request | Answer |
|---|---|
| `GET /api/_dashboards` | the dashboards you may open |
| `GET /api/_dashboards/sales` | the layout: visible widgets, their periods and data URLs |
| `GET /api/_dashboards/sales/widgets/revenue?period=7d` | one widget's data |

Errors are RFC 9457 problems with stable codes (`validation_failed` with `period_not_allowed`, `payload_too_large`, `rate_limited`, …). Each dashboard also gets a sidebar entry.

## Settings (`config/dashboards.ts`)

| Key | Default | What |
|---|---|---|
| `enabled` | `true` | serve the endpoints |
| `path` | `/api/_dashboards` | URL prefix; its last segment must start with `_`, and it may not be `/api`, `/api/v1`, `/auth` or another reserved prefix, nor overlap `uiPath` |
| `uiPath` | `/dashboards` | where the sidebar links (`<uiPath>/<name>`) |
| `navigation` / `navigationGroup` | `true` / `Dashboards` | sidebar entries |
| `cacheTtl` | `60` (`DASHBOARDS_CACHE_TTL`) | seconds a widget result is cached, per tenant, user and row filter; `0` = off |
| `cacheStore` | app default | framework cache store |
| `maxRows` | `20000` | most rows one widget may read; above it the widget asks for a shorter period |
| `rateLimit` | `120` | requests (every endpoint) per user per minute (`false` = off) |
| `maxConcurrent` | `4` | computations at once in this process |
| `timeoutMs` | `10000` | time per request, access checks and cache included; a slower one answers 503 |

## Limits of 0.1

The framework's query builder can count but not yet sum or group in SQL, so sums, averages, minimums, maximums, tables and long trends read the matching rows (up to `maxRows`) and aggregate them in the server. Counts are done in SQL, except on a model whose policy's `view` reads the record (then counts read rows too, so they honour it). See `RFC.md` "Framework gaps". `@strutvane/ui` does not have a dashboard screen yet.

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage (real SQLite and PGlite), tsdown
```
