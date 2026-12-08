# @strutvane/dashboards

## 0.1.0

### Minor Changes

- d07f251: First release: dashboards declared in code (`defineDashboard` with `stat`, `trend` and `table`
  widgets; `count`/`sum`/`avg`/`min`/`max`), computed on the server through the framework's query
  builder inside the tenant and the actor's `viewAny` row filter, served as JSON under
  `/api/_dashboards` with a sidebar entry per dashboard. Deny by default, per-actor cache keys,
  rate, concurrency and time limits, `node strut install:dashboards` and `node strut make:dashboard`.
