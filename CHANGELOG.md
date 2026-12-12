# @strutvane/dashboards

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
