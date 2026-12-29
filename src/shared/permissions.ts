/**
 * The permission names dashboards check, built in one place so the handler, the starter
 * `make:dashboard` writes and the grants the CLI prints can never disagree
 * (vishwajit-vm/strutvane-auth#29: a team role's `*` doesn't cover them yet, so the developer has
 * to name each one).
 *
 * Browser-safe.
 *
 * @module
 */

/**
 * The permission a widget needs on its model: `<resource>.viewAny`, where the resource is the
 * widget's `resource` option or its model's resource name, from its table (`posts` → `post`). A widget
 * is a list-level read, so it needs the same permission as the model's list.
 *
 * @example
 * viewAnyPermission('post') // 'post.viewAny'
 */
export function viewAnyPermission(resource: string): `${string}.viewAny` {
  return `${resource}.viewAny`
}

/**
 * The permission `node strut make:dashboard <name>` gives a new dashboard: `dashboards.<name>`.
 * A dashboard may use any other permission; this is only the starter's.
 *
 * @example
 * dashboardPermissionFor('sales') // 'dashboards.sales'
 */
export function dashboardPermissionFor(name: string): `dashboards.${string}` {
  return `dashboards.${name}`
}
