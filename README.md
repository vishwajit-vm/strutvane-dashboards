# strutvane-dashboards

[![npm](https://img.shields.io/npm/v/@strutvane/dashboards)](https://www.npmjs.com/package/@strutvane/dashboards)

**npm:** [`@strutvane/dashboards`](https://www.npmjs.com/package/@strutvane/dashboards) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

**Admin dashboards for Strutvane apps**: declare stat cards (with a comparison to the previous period), trends over time buckets and top-N tables in code; the server computes them from your models, inside the tenant and the user's permissions, and serves them as JSON for `@strutvane/ui` (think Filament widgets or Nova metrics).

| | |
|---|---|
| Package | [`@strutvane/dashboards`](https://www.npmjs.com/package/@strutvane/dashboards) (plain 0.x on npm; changes in the [CHANGELOG](CHANGELOG.md)) |
| Needs | `@strutvane/framework` ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0 (peer) |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Design | [`RFC.md`](RFC.md) (scope, threat model, framework gaps) |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT © Vishwajit Mall |

## Install

```bash
node strut add dashboards
```

`node strut add` installs the npm package and runs its installer in one step. On framework 0.5, `npm install @strutvane/dashboards` followed by `node strut install:dashboards` does the same. Dashboards 0.2 needs `@strutvane/framework` `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`.

The installer writes `config/dashboards.ts`, `app/dashboards/index.ts`, `app/providers/dashboards.provider.ts`, adds `DASHBOARDS_CACHE_TTL` to `.env` and `.env.example`, and registers the provider. Running it twice changes nothing. It never edits your policies (`app/policies/*`).

`app/dashboards/index.ts` starts with **no dashboard**: a fresh app has no model of its own yet, so the file only holds a commented guide. It compiles and boots as it is, and `GET /api/_dashboards` answers an empty list.

**Next step:** create a dashboard on one of your own models:

```bash
node strut make:dashboard content   # writes app/dashboards/content.ts and lists it in app/dashboards/index.ts
```

Add its widgets, then grant its permission (`dashboards.content`) to the roles that should see it. A widget shows only what the model's policy lets the user list (see [Who sees what](#who-sees-what)).

**A dashboard on users** needs a decision only you can make. The skeleton's `app/policies/user.policy.ts` lets nobody list users, admins included, so every widget on `User` stays hidden (and its URL answers 404) until you add the rules yourself. For example, to let admins see users (everyone else still sees only their own record):

```ts
// app/policies/user.policy.ts
import { type AuthUser, hasAdminRole } from '@strutvane/framework'
import type { User } from '../models/user.ts'

export default class UserPolicy {
  viewAny(actor: AuthUser | null): boolean {
    return hasAdminRole(actor)
  }

  // view() and viewScope() must agree: widgets that read rows ask view() for each one.
  view(actor: AuthUser | null, user: User): boolean {
    return hasAdminRole(actor) || (actor !== null && String(actor.id) === String(user.id))
  }

  viewScope(actor: AuthUser | null): boolean {
    return hasAdminRole(actor)
  }
}
```

That rule applies wherever the `UserPolicy` is checked, not only to dashboards: your own `authorize()` / `allows()` calls, and any users API or screen you add (framework 0.4 generates none: `users` is an internal table). The user must also have the `user.viewAny` permission, which the skeleton's `admin` role has.

**Only without tenancy.** The skeleton's `users` table is shared by every team (`{ global: true }`, no tenant column), so in an app with tenancy on, a count of users would count other teams' people. There, widgets on `User` are switched off like any invalid widget (left out of the layout, 404, logged as `dashboards.widget_invalid` with the reason); count a table whose rows belong to the team instead, such as its members. If your `users` table has a tenant column, its widgets work with tenancy on too. The provider reads whether tenancy is on from the app; a handler you build yourself needs `tenancy: true | false`, or it treats widgets on `users` as unsafe and switches them off. Independently of that, a request that carries a tenant never reads a shared `users`: its widgets are left out of that request's layout and answer 404.

`@strutvane/auth`'s bookkeeping columns are never usable, on `users` or anywhere: the two-factor state (`two_factor_secret`, `two_factor_confirmed_at`, every `two_factor_*`) and `current_team_id`, besides the secrets (`password`, `remember_token`, recovery codes).

`node strut remove dashboards` undoes everything the installer did: the provider and config registrations and the `.env` keys, and it deletes the files it wrote while they are still as written (including the ones 0.1.0 wrote). Files you changed or added (for example from `make:dashboard`) are kept; the ones that import `@strutvane/dashboards` are named, because they no longer compile once the package is gone, so delete them (or their imports) before `npm run typecheck`.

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
      dateField: 'issued_on', interval: 'day', periods: ['30d', '90d'], chart: 'bar',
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
- **Formats** (`format`, a hint for the screen; the server never rounds): `number` (default), `currency` (2 decimals, **no currency symbol**: the contract carries no currency code, so name it in the label, e.g. "Revenue (EUR)") and `percent` (a **ratio**: `0.25` is shown as 25 %; a column that stores `25` for 25 % should use `number`).
- **Charts:** a `trend` is drawn as a line, or as bars with `chart: 'bar'`.
- **Typed:** column names come from your generated model types, so `sum('totl')` does not compile. Columns are checked again at boot (see below).

### Which columns a widget may use

| Role | Columns |
|---|---|
| `sum`/`avg`/`min`/`max` | integer, bigInteger, decimal, double |
| `dateField` (periods, trend buckets) | date, timestamp |
| `groupBy` (tables) | enum, boolean, foreign id, integer, decimal, short string (varchar) whose values **repeat**: a status, a category, an author's name (not a double: its values rarely repeat) |

Never usable, in any role: ids, the tenant column, `deleted_at`, long text (`text`), and every column the framework keeps out of API output (`.hidden()`, `.secret()`, the model's `hidden`, and names it treats as secrets such as `password`, `*_token`, `api_key`, `access_key`, `recovery_codes`), plus a broader list of secret-like names (`passcode`, `*_digest`, `*_signing_key`, …). Also never usable: `@strutvane/auth`'s bookkeeping (`two_factor_*`, `current_team_id`). Internal tables (framework and identity bookkeeping such as sessions, tokens, roles and every `team_*` table) can't be read at all, with one exception: `users`, whose access is your own `UserPolicy`, and only while tenancy is off or `users` has a tenant column (see "A dashboard on users"). In a request without a tenant, widgets on tenant tables are left out of the layout (their data would answer 403).

A `table` refuses a **unique** `groupBy` (a column with a unique index, alone or with the tenant column, such as `email`): every group would be one record, so the "table" would list every value (every e-mail address) instead of summarising. Group by a column whose values repeat, or show the records in a list screen.

Grouped values are stored text: they are returned as `{ key, value }` rows and kept apart exactly as stored (`Ada`, `ada` and `Adá` are three groups on every database, even where the collation compares them as equal); a value such as `__proto__` is an ordinary group.

### When a widget is wrong

A widget is checked twice:

- **Its shape, where `stat`/`trend`/`table`/`defineDashboard` run** (a bad name, `limit: 500`, an unknown interval, two widgets with one name): it throws a `DashboardsDefinitionError` at import, like a type error, so you see it on the first run or test.
- **Its columns, against the database schema, at boot.** Columns change with migrations, so a widget that no longer fits its model (a dropped or renamed column, a text column, a unique `groupBy`) **never stops the app from booting**. That widget alone is switched off: it is left out of the layout and answers 404 like a widget that doesn't exist, while the app, the dashboard and every other widget keep working. Two dashboards with the same name are both switched off.
- **The report:** `dashboards.widget_invalid` (or `dashboards.dashboard_invalid`) at error level in your logs, with the problem and the file and line the widget was defined at. With `APP_ENV=local` it is also printed to the terminal in a frame, with how to fix it. Fix the widget and restart.
- **At request time** (a handler built without the provider, or a schema registered after boot), a widget that fails its check the same way, or whose table isn't migrated yet, is switched off the same way: left out of the layout and 404 for its data. It is logged once per schema (`dashboards.widget_invalid`, or `dashboards.widget_failed` for a missing table), not on every request, and checked again when the schema changes (watch mode after a migration), so a fix heals it without a restart.
- **A widget whose model's policy throws** (a policy store that is down) is left out of the layout with a logged `dashboards.widget_failed` (at most once a minute per widget and error), and its data answers 500. Only users who may open the dashboard get that far. The layout and the other widgets still answer.
- **Signed out**, every dashboards URL answers the same 401, whether the dashboard or widget exists, is switched off or was never defined.

## Who sees what

1. Signed-out requests get 401.
2. A user sees a dashboard only with its `permission` (others get 404, as if it didn't exist).
3. A user sees a widget only when **both** of these allow it, exactly as for the model's own CRUD API:
   - the model's **policy** (`app/policies/<model>.policy.ts`; a model without one is admins only): `viewAny`, its list scope (`viewScope`) **applied to the numbers**, its readable fields covering every column the widget reads, and a `view(user, record)` asked per row;
   - your **PermissionProvider**: `<model>.viewAny` (the model's permission name, e.g. `invoice.viewAny` for `class Invoice`), whose row filter also applies to the numbers, and its readable fields (`filterableFields`) when it implements them: every column the widget reads must be among them, and an empty set means nothing is readable.

   So a widget never counts a row, or sums a field, the user couldn't see through the API. A widget the user may not see is absent from the layout and answers 404, like one that doesn't exist.

   Only a literal `true` allows, as in the framework's gate: a policy's `before()` answering `true` reads every row, `undefined` falls through to `viewScope`, and anything else (`false`, `null`, a string, an object, a number, a promise from an `async before()`) shows no rows. The same holds for the PermissionProvider: only `{ allowed: true }` grants.
4. Every number is computed inside the request's tenant; without a tenant, tenant-scoped widgets answer 403.

Without a PermissionProvider (for example, before `@strutvane/auth` is installed) every dashboard is closed. Models must be named classes (`export class Invoice extends Model('invoices') {}`), because policies and permissions are found by the class name.

**Rate limits:** the endpoints are answered before route middleware runs, so your `throttle:api` does not cover them. Every request (list, layout and widget data) counts against `rateLimit`; each request has `timeoutMs` in total (access checks and cache included); one user runs at most two computations at once, and the rest of their requests (a dashboard page asks for every widget together) wait their turn within `timeoutMs`; more than 50 waiting answer 429; identical requests share one computation.

### Permissions to grant

Each dashboard checks its own `permission` (`node strut make:dashboard <name>` gives it `dashboards.<name>`), and each widget checks `<resource>.viewAny`, where the resource is the widget's `resource` option or its model's class name in lowerCamel (`Post` → `post.viewAny`). `dashboardPermissions(dashboards)` from `@strutvane/dashboards/server` lists them for your own dashboards, computed the same way the endpoints check them. `node strut install:dashboards` and `make:dashboard` print them too.

**Team roles:** inside a team, a role's `*` doesn't cover these yet ([vishwajit-vm/strutvane-auth#29](https://github.com/vishwajit-vm/strutvane-auth/issues/29)), so name each one in `config/auth.ts`. For the `content` dashboard on `Post`:

```ts
roles: {
  owner: { scope: 'tenant', permissions: ['*', 'dashboards.content', 'post.viewAny'] },
},
```

Grant a team role only widgets on team data (models with a `tenantId` column). On any other model, `users` included, the numbers cover every team. The model's policy must still allow the widget (point 3 above).

## Endpoints

| Request | Answer |
|---|---|
| `GET /api/_dashboards` | the dashboards you may open |
| `GET /api/_dashboards/sales` | the layout: visible widgets, their periods and data URLs |
| `GET /api/_dashboards/sales/widgets/revenue?period=7d` | one widget's data |

A `table` grouped by a string column answers with `openKeys: true`: its row keys are text stored in your rows (anything a user could type, `<script>` and `__proto__` included). Draw them as text, never as HTML, and look them up with a `Map` or `Object.hasOwn`. The same holds, and the marker is set, for related ids that aren't whole numbers or UUIDs and for numeric groups with a key that isn't a plain number. Enum and boolean groups never carry it. `@strutvane/charts` uses the same marker (`meta.openKeys`).

Errors are RFC 9457 problems with stable codes (`validation_failed` with `period_not_allowed`, `payload_too_large`, `rate_limited`, …).

## The screens (`@strutvane/ui`)

Each dashboard is an admin screen that `@strutvane/ui` draws (RFC-0016): a grid of cards at `<uiPath>/<name>` (`/dashboards/sales`), with a period control, in the sidebar group "Dashboards", re-fetched every `cacheTtl` seconds (at least 30; 60 when caching is off) while the page is open. The package ships no UI code: the provider registers one `widget-grid` screen per dashboard in its `boot()` (only while `enabled`), and the framework serves it in the admin manifest.

- **Who sees a screen:** only users your PermissionProvider grants the dashboard's `permission`, in a tenant or not. Guests and users without the grant don't get it in their manifest, and without a PermissionProvider nobody does. Which widgets appear is still decided per user by the layout endpoint (rule 3 above), and every endpoint still checks access itself.
- **Labels:** a dashboard's title and description are catalog keys with your definition's text as the fallback: `dashboards.dashboard.<name>.title` and `.description`. The sidebar group is `dashboards.nav.group` ("Dashboards"), or `dashboards.nav.configured_group` when you set `navigationGroup`. Define these keys in your app's catalog to translate them; the language follows each request. Titles longer than 80 characters (descriptions 200, the group 40) are cut with "…".
- **Icons:** `icon` must be a [Tabler](https://tabler.io/icons) name (lowercase letters, digits and `-`); anything else is left out of the sidebar, with a warning at boot.
- **A page already at `/dashboards/<name>`:** the boot stops with `screen_path_conflict`; move the screens with `uiPath`. A dashboard `name` longer than 53 characters can't be a screen id and stops the boot too.
- **The layout** now tells the screen how to draw each widget: `display` is `stat`, `line`, `bar` or `table` (additive; the wire `version` stays 1).

## Settings (`config/dashboards.ts`)

| Key | Default | What |
|---|---|---|
| `enabled` | `true` | serve the endpoints |
| `path` | `/api/_dashboards` | URL prefix; its last segment must start with `_`, and it may not be `/api`, `/api/v1`, `/auth` or another reserved prefix, nor overlap `uiPath` |
| `uiPath` | `/dashboards` | where `@strutvane/ui` shows each dashboard (`<uiPath>/<name>`) |
| `navigation` / `navigationGroup` | `true` / `Dashboards` | show the screens in the sidebar, and under which heading (`false`: reachable by link only) |
| `cacheTtl` | `60` (`DASHBOARDS_CACHE_TTL`) | seconds a widget result is cached, per tenant, user and row filter; `0` = off |
| `cacheStore` | app default | framework cache store |
| `maxGroups` | `10000` | most groups one table widget may have (counted before its `limit`); above it the widget asks for a shorter period, never a truncated table (1 to 1,000,000) |
| `maxRows` | `20000` | most rows one widget may read where rows are still read (see Limits); above it the same 422 |
| `rateLimit` | `120` | requests (every endpoint) per user per minute (`false` = off) |
| `maxConcurrent` | `4` | computations at once in this process |
| `timeoutMs` | `10000` | time per request, access checks and cache included; a slower one answers 503 |

## Limits

Every widget is aggregated in the database through the framework's query builder (framework 0.5 `aggregate()`, RFC-0014): a stat is one statement per window, a trend one statement grouped by the UTC time bucket (weeks start on Monday), a table one statement grouped by its column. The tenant scope, soft deletes, the policy's list scope and the row filter are part of the same statement, so they apply before grouping, and sums of integer and decimal columns are exact. The answers are the same as when dashboards aggregated the rows itself (an equivalence test compares both on SQLite, PostgreSQL and MySQL). A table fetches all its groups (at most `maxGroups`) and ranks them in the server, so ties and averages order exactly as before.

Rows are still read (only the columns the widget uses, at most `maxRows`) in three cases, because SQL can't give the same answer:

- the model's policy has a `view(user, record)` that reads the record: it is asked for each row, as the CRUD API does, and a database can't run it;
- a table grouped by a string column on MySQL or MariaDB: their default collations compare `Ada`, `ada` and `Adá` as equal, so SQL grouping would merge values dashboards keeps apart;
- `sum` or `avg` of a decimal with more than 15 digits on SQLite (floating point storage), which the framework refuses to sum inexactly.

When a request runs out of time (`timeoutMs`), its running statement is cancelled (the signal goes to the query builder).

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage (real SQLite and PGlite), tsdown
```

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
