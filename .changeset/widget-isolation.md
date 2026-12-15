---
"@strutvane/dashboards": patch
---

One widget that doesn't fit its model no longer stops the app. A widget whose columns don't match the schema (a missing or renamed column, long text, a unique `groupBy`) is switched off at boot: it is left out of the layout and answers 404 like a widget that doesn't exist, while the app, the dashboard and the other widgets keep working. It is logged once as `dashboards.widget_invalid` with the file and line it was defined at, and with `APP_ENV=local` also printed to the terminal with how to fix it. Two dashboards with the same name are both switched off. Shape mistakes (a bad name or limit) still throw where the widget is defined.

A widget that fails at request time (its table isn't migrated, its model's policy throws) is left out of the layout with a logged error and its data answers 500; the layout and the other widgets still answer.

`table` refuses a unique `groupBy` column (one row per record would list every value, such as every e-mail address) and doubles, with the reason; long text stays refused and now says why. Columns the framework keeps out of API output are never usable, the secret-name list is wider, and internal tables (sessions, tokens, roles…) are refused, except `users`, which your `UserPolicy` governs.

The `make:dashboard` stub and the `app/dashboards/index.ts` guide show a working table, and `npm run test:integration` checks a dashboard on MySQL 8.4 and PostgreSQL 18.
