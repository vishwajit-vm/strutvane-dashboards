---
"@strutvane/dashboards": minor
---

Dashboards now appear in `@strutvane/ui` as admin screens (RFC-0016). Needs `@strutvane/framework` 0.5.

- **One screen per dashboard:** the provider registers a `widget-grid` screen at `<uiPath>/<name>` in its `boot()` (only while `enabled`), in the sidebar group "Dashboards" (`navigationGroup`; `navigation: false` keeps it out of the sidebar). The framework serves it only to users your PermissionProvider grants the dashboard's `permission`; guests and everyone else don't see it, and without a PermissionProvider nobody does. The screen refreshes every `cacheTtl` seconds (at least 30).
- **Labels from catalogs:** titles and descriptions are the keys `dashboards.dashboard.<name>.title` / `.description` with the definition's text as fallback, and the group is `dashboards.nav.group`, so apps translate them per request. The package catalog is added with `app.addMessages`.
- **`display` in the layout:** each widget says how to draw it (`stat`, `line`, `bar`, `table`; additive, the wire `version` stays 1). A `trend` gets a `chart: 'line' | 'bar'` option (default `line`).
- **Formats documented:** `currency` is drawn with 2 decimals and no symbol; `percent` is a ratio (`0.25` → 25 %).
- On a framework without the screen registry, the 0.1 `app.navigation` entries are the fallback.
- `path` and `uiPath` with an empty segment (`//`) are refused at boot. A page already at a screen's path stops the boot with `screen_path_conflict` (move `uiPath`).
- The framework peer is now `^0.5.0`. The installer still never edits app policies.
