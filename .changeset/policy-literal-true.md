---
"@strutvane/dashboards": patch
---

Policy results: only a literal `true` admits. A class policy's `before()` answer for `view` now decides a widget's rows exactly as the framework's gate does (`true` reads every row, `undefined` falls through to `viewScope`, anything else shows no rows), and a PermissionProvider decision grants only with `allowed: true`.
