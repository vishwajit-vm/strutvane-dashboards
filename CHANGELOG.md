# @strutvane/dashboards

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
