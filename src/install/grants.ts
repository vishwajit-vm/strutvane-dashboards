/**
 * What `node strut install:dashboards` and `node strut make:dashboard` print about permissions:
 * which ones dashboards check, and a `config/auth.ts` line that grants them to a team role.
 *
 * Why it exists: inside a team, `@strutvane/auth` doesn't let a role's `*` cover
 * `dashboards.<name>` or `<model>.viewAny` yet (vishwajit-vm/strutvane-auth#29; whether it should
 * is open), so a team member sees no dashboard until each permission is named. The names come from
 * `shared/permissions.ts`, the same functions the handler and the `make:dashboard` starter use, so
 * the printed grants can't drift from what is enforced.
 *
 * Sentences come from the catalog (RFC-0003); only the `config/auth.ts` line is built here,
 * because it is code, not prose.
 *
 * @module
 */
import { formatMessage } from '../shared/messages.ts'
import { dashboardPermissionFor, viewAnyPermission } from '../shared/permissions.ts'

/** The issue that decides whether a team role's `*` should cover these permissions. */
export const TEAM_WILDCARD_ISSUE = 'https://github.com/vishwajit-vm/strutvane-auth/issues/29'

/**
 * The dashboard the guide in the generated `app/dashboards/index.ts` builds (`content`, widgets
 * on a `Post` model), and so the one the printed team-role line grants: there is no dashboard yet
 * at install time, and a post is the kind of data a team holds.
 */
export const GUIDE_EXAMPLE: { readonly dashboard: string; readonly resource: string } =
  Object.freeze({ dashboard: 'content', resource: 'post' })

/** The permissions the guide's `content` dashboard checks (see `test/grants.test.ts`). */
export const GUIDE_PERMISSIONS: readonly string[] = Object.freeze([
  dashboardPermissionFor(GUIDE_EXAMPLE.dashboard),
  viewAnyPermission(GUIDE_EXAMPLE.resource),
])

/**
 * A team-role line for `config/auth.ts`: the role keeps `*` and names each permission.
 *
 * @example
 * teamRoleLine(['dashboards.sales'])
 * // "  owner: { scope: 'tenant', permissions: ['*', 'dashboards.sales'] },"
 */
export function teamRoleLine(grants: readonly string[], role = 'owner'): string {
  const list = ['*', ...grants].map((grant) => `'${grant}'`).join(', ')
  return `  ${role}: { scope: 'tenant', permissions: [${list}] },`
}

/**
 * The installer's permissions message, one line per sentence (plus the `config/auth.ts` line).
 *
 * @example
 * ctx.log.info(installGrantsMessage())
 */
export function installGrantsMessage(): string {
  return [
    formatMessage('dashboards.install.permissions'),
    formatMessage('dashboards.install.team_roles', { issue: TEAM_WILDCARD_ISSUE }),
    teamRoleLine(GUIDE_PERMISSIONS),
    formatMessage('dashboards.install.team_data_only'),
  ].join('\n')
}

/**
 * What `make:dashboard <name>` prints after creating the starter: its permission is
 * `dashboards.<name>`, the one a team role must name.
 *
 * @example
 * makeGrantsMessage('sales')
 */
export function makeGrantsMessage(name: string): string {
  const permission = dashboardPermissionFor(name)
  return [
    formatMessage('dashboards.make.team_roles', { permission, issue: TEAM_WILDCARD_ISSUE }),
    teamRoleLine([permission]),
  ].join('\n')
}
