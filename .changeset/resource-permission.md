---
"@strutvane/dashboards": minor
---

A widget's default resource is now the framework's resource name for its model's **table** (vishwajit-vm/strutvane-dashboards#13): `Model.metadata().model` in lowerCamel, so `invoices` → `invoice.viewAny`, `invoice_lines` → `invoiceLine.viewAny`, `people` → `person.viewAny`. It used to be the class name in lowerCamel. This is the name the framework's CRUD API, resource catalog and role map use, and the one `@strutvane/charts` asks for, so one grant (`'invoice.*'`) opens a model's list, charts and widgets. `permissionNameOf(model)` returns the new name and reads the registered schema, so a widget's default `resource` is now resolved on first use (after boot) instead of at import. Models must still be named classes, because the class policy is found by the class name. An explicit `resource` is unchanged: asked as written, deny by default.

**Upgrade note:** nothing changes when a model's class name matches its table (`class Invoice extends Model('invoices')`). If a class name differs from its table (`class Bill extends Model('invoices')`), rename grants such as `bill.viewAny` to the table's resource name (`invoice.viewAny`), or set `resource: 'bill'` on the widget to keep the old name. `dashboardPermissions(dashboards)` lists the new names once the schema is registered.
