# @strutvane/dashboards

## 0.3.5

### Patch Changes

- d9ecf16: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.3.4

### Patch Changes

- 11628b1: Policy results: only a literal `true` admits. A class policy's `before()` answer for `view` now decides a widget's rows exactly as the framework's gate does (`true` reads every row, `undefined` falls through to `viewScope`, anything else shows no rows), and a PermissionProvider decision grants only with `allowed: true`.

## 0.3.3

### Patch Changes

- d9cf615: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.3.2

### Patch Changes

- 127a89e: A dashboard page load no longer trips the dashboard rate limit. One user could have only two widget computations in flight, and every further request was refused with 429 ("Too many dashboard requests"), but a page asks for all its widgets at once. Now one user still runs at most two computations at once, and the rest wait their turn (within `timeoutMs`, and given up when the browser goes away). Only more than 50 waiting computations answer 429 (#20).

## 0.3.1

### Patch Changes

- a36febd: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.3.0

### Minor Changes

- 3152334: Widgets are now aggregated in the database through the framework's `aggregate()` (framework 0.5, RFC-0014). Before, counts were pushed down and everything else read up to `maxRows` rows and was aggregated in JavaScript. The answers are the same: an equivalence test compares both paths on SQLite, PostgreSQL and MySQL. Large tables no longer hit the row cap.
  
  - A stat is one statement per window. A trend is one statement grouped by its UTC bucket (the per-bucket `COUNT(*)` loop is gone; `PER_BUCKET_COUNT_LIMIT` is deprecated and unused). A table is one statement grouped by its column, with every group ranked in the server, so ties and averages order exactly as before.
  - New setting `maxGroups` (default 10,000; `config/dashboards.ts`, `createDashboardsHandler`): a table with more groups answers 422 `payload_too_large`, never a truncated table. `maxRows` still applies in the three cases that read rows: a policy `view(user, record)` that reads the record, a string table on MySQL/MariaDB (their collations would merge `Ada`, `ada` and `Adá`), and an exact `sum`/`avg` of a decimal over 15 digits on SQLite.
  - A request that runs out of time cancels its running statement: the signal is now handed to the builder (`withSignal()`).

## 0.2.2

### Patch Changes

- e34ce91: `node strut install:dashboards` and `node strut make:dashboard` now print the permissions dashboards check (`dashboards.<name>`, `<model>.viewAny`) and a ready-to-paste `config/auth.ts` team-role line, because a team role's `*` doesn't cover them yet (vishwajit-vm/strutvane-auth#29). New `dashboardPermissions(dashboards)` in `@strutvane/dashboards/server` lists the names the endpoints check. README: "Permissions to grant".

## 0.2.1

### Patch Changes

- ddbcac9: One widget that doesn't fit its model no longer stops the app. A widget whose columns don't match the schema (a missing or renamed column, long text, a unique `groupBy`) is switched off at boot: it is left out of the layout and answers 404 like a widget that doesn't exist, while the app, the dashboard and the other widgets keep working. It is logged once as `dashboards.widget_invalid` with the file and line it was defined at, and with `APP_ENV=local` also printed to the terminal with how to fix it. Two dashboards with the same name are both switched off. Shape mistakes (a bad name or limit) still throw where the widget is defined.
  
  At request time, a widget that fails its check for any reason (its columns, or a table that isn't migrated) is switched off the same way (404, never a 500 that would tell a real name from a typo) and logged once per schema, not once per request; a new schema re-checks it, so a fix heals without a restart. A widget whose model's policy throws is left out of the layout with a logged error and its data answers 500; the layout and the other widgets still answer. Repeated 403 (no tenant) and 500 answers are logged at most once a minute per dashboard, widget and error (and actor, for a refused tenancy), with the number left out in the next line (`suppressed`), on a monotonic clock; a missing tenant condition (`TenantScopeMissingError`) is logged every time. Signed out, every dashboards URL answers the same 401.
  
  A `table` grouped by a string column (or by related ids that aren't whole numbers or UUIDs, or by a numeric column with a key that isn't a plain number) answers with `openKeys: true`: its keys are stored text, to be drawn as text and looked up with a `Map`, as in `@strutvane/charts`. Cached 0.2.0 results are not reused (they lack the marker). Cache keys also hold a fingerprint of the widget's definition and its table's schema, so a widget redefined under the same name, or a migration, never gets an old result.
  
  `table` refuses a unique `groupBy` column (one row per record would list every value, such as every e-mail address) and doubles, with the reason; long text stays refused and now says why. Columns the framework keeps out of API output are never usable, the secret-name list is wider, and internal tables (flagged internal, on the framework's list such as sessions, tokens and roles, or any `team_*` table) are refused, except `users`, which your `UserPolicy` governs, and only while tenancy is off or `users` has a tenant column: the skeleton's `users` is shared by every team, so with tenancy on its widgets are switched off. A request that carries a tenant never reads it either, whatever tenancy the handler was told. `@strutvane/auth`'s bookkeeping columns (`two_factor_*`, `current_team_id`) are never usable. In a request without a tenant, widgets on tenant tables are left out of the layout instead of answering 403. A handler built without the provider takes a new `tenancy` option (and `resolveWidget` a matching `{ tenancy }`).
  
  A PermissionProvider's readable fields are read strictly, as in `@strutvane/charts`: an empty set means nothing is readable, so a widget that reads any column is hidden (it was read as "no field rules"). A plain count still shows.
  
  The `make:dashboard` stub and the `app/dashboards/index.ts` guide show a working table, and `npm run test:integration` checks a dashboard on MySQL 8.4 and PostgreSQL 18.

## 0.2.0

### Minor Changes

- 568f800: Dashboards now appear in `@strutvane/ui` as admin screens (RFC-0016). Needs `@strutvane/framework` 0.5.
  
  - **One screen per dashboard:** the provider registers a `widget-grid` screen at `<uiPath>/<name>` in its `boot()` (only while `enabled`), in the sidebar group "Dashboards" (`navigationGroup`; `navigation: false` keeps it out of the sidebar). The framework serves it only to users your PermissionProvider grants the dashboard's `permission`; guests and everyone else don't see it, and without a PermissionProvider nobody does. The screen refreshes every `cacheTtl` seconds (at least 30).
  - **Labels from catalogs:** titles and descriptions are the keys `dashboards.dashboard.<name>.title` / `.description` with the definition's text as fallback, and the group is `dashboards.nav.group`, so apps translate them per request. The package catalog is added with `app.addMessages`.
  - **`display` in the layout:** each widget says how to draw it (`stat`, `line`, `bar`, `table`; additive, the wire `version` stays 1). A `trend` gets a `chart: 'line' | 'bar'` option (default `line`).
  - **Formats documented:** `currency` is drawn with 2 decimals and no symbol; `percent` is a ratio (`0.25` → 25 %).
  - `path` and `uiPath` with an empty segment (`//`) are refused at boot. A page already at a screen's path stops the boot with `screen_path_conflict` (move `uiPath`).
  - The framework peer is now `^0.5.0`. The installer still never edits app policies.

### Patch Changes

- dd194b2: A widget URL with a parameter named like a built-in object member (for example `?toString=`) now answers 422 with the field error, instead of a 500.

## 0.1.1

### Patch Changes

- dd1ff7a: The installer no longer writes an example dashboard on `User`, which showed nothing even to admins (the app's `UserPolicy` lets nobody list users). `app/dashboards/index.ts` now starts with no dashboard and a short guide to a first one on one of your own models, and the installer's last message says what to do next: `node strut make:dashboard <name>`, and, for a dashboard on users, the `viewAny`/`view`/`viewScope` rules to add to `app/policies/user.policy.ts` yourself (the README has the whole file and says what else that rule opens). The installer never edits your policies.
  
  `node strut remove dashboards` now undoes everything the installer did, including deleting the files it wrote while they are unchanged (also those written by 0.1.0), so the app still type-checks afterwards. Files you changed or added are kept, and the ones that still import `@strutvane/dashboards` are named.
  
  The README documents `node strut add dashboards` (`node strut install:dashboards` arrives with framework 0.5), says the package is on npm, and explains that the sidebar entry and the `/dashboards/<name>` screen come with RFC-0016.

## 0.1.0

### Minor Changes

- d07f251: First release: dashboards declared in code (`defineDashboard` with `stat`, `trend` and `table`
  widgets; `count`/`sum`/`avg`/`min`/`max`), computed on the server through the framework's query
  builder inside the tenant and the actor's `viewAny` row filter, served as JSON under
  `/api/_dashboards` with a sidebar entry per dashboard. Deny by default, per-actor cache keys,
  rate, concurrency and time limits, `node strut install:dashboards` and `node strut make:dashboard`.
