---
"@strutvane/dashboards": patch
---

`node strut install:dashboards` and `node strut make:dashboard` now print the permissions dashboards check (`dashboards.<name>`, `<model>.viewAny`) and a ready-to-paste `config/auth.ts` team-role line, because a team role's `*` doesn't cover them yet (vishwajit-vm/strutvane-auth#29). New `dashboardPermissions(dashboards)` in `@strutvane/dashboards/server` lists the names the endpoints check. README: "Permissions to grant".
