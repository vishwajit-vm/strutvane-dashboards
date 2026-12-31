---
"@strutvane/dashboards": minor
---

Widgets are now aggregated in the database through the framework's `aggregate()` (framework 0.5, RFC-0014). Before, counts were pushed down and everything else read up to `maxRows` rows and was aggregated in JavaScript. The answers are the same: an equivalence test compares both paths on SQLite, PostgreSQL and MySQL. Large tables no longer hit the row cap.

- A stat is one statement per window. A trend is one statement grouped by its UTC bucket (the per-bucket `COUNT(*)` loop is gone; `PER_BUCKET_COUNT_LIMIT` is deprecated and unused). A table is one statement grouped by its column, with every group ranked in the server, so ties and averages order exactly as before.
- New setting `maxGroups` (default 10,000; `config/dashboards.ts`, `createDashboardsHandler`): a table with more groups answers 422 `payload_too_large`, never a truncated table. `maxRows` still applies in the three cases that read rows: a policy `view(user, record)` that reads the record, a string table on MySQL/MariaDB (their collations would merge `Ada`, `ada` and `Adá`), and an exact `sum`/`avg` of a decimal over 15 digits on SQLite.
- A request that runs out of time cancels its running statement: the signal is now handed to the builder (`withSignal()`).
