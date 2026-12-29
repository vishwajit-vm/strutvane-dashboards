/**
 * Every sentence the package sends or prints, in one catalog (RFC-0003: messages come from catalogs, never
 * hard-coded). Apps translate by passing a partial catalog over this one; keys are stable, and the
 * last segment of a `dashboards.issue.*` key is the issue `code` clients react to.
 *
 * Placeholders are `{name}`; a missing parameter stays visible as `{name}` rather than becoming
 * "undefined". Browser-safe.
 *
 * @module
 */

/** A message catalog: key → text with `{placeholders}`. */
export type MessageCatalog = Readonly<Record<string, string>>

/** The English catalog. */
export const DASHBOARDS_MESSAGES_EN: MessageCatalog = Object.freeze({
  // The sidebar group of the dashboard screens (RFC-0016). Dashboard titles and descriptions are
  // the app's own text: their keys are `dashboards.dashboard.<name>.title` / `.description`, with
  // the definition's label as the fallback, so an app translates them in its own catalog.
  'dashboards.nav.group': 'Dashboards',
  'dashboards.problem.not_found': 'There is no dashboard or widget with this name.',
  'dashboards.problem.forbidden': 'You may not view this dashboard or widget.',
  'dashboards.problem.unauthenticated': 'Sign in to view dashboards.',
  'dashboards.problem.validation_failed': 'The dashboard request has invalid parameters.',
  'dashboards.problem.method_not_allowed': 'Dashboards can only be read (GET).',
  'dashboards.problem.payload_too_large':
    'This widget has too many groups or records to compute. Choose a shorter period.',
  'dashboards.problem.rate_limited': 'Too many dashboard requests. Wait a moment and try again.',
  'dashboards.problem.service_unavailable':
    'The widget took too long or the server is busy. Try again shortly.',
  'dashboards.problem.internal_error': 'The widget could not be computed. The error was logged.',
  'dashboards.issue.unknown_parameter': '"{parameter}" is not a widget parameter. Use period.',
  'dashboards.issue.repeated_parameter': '"{parameter}" was given more than once. Give it once.',
  'dashboards.issue.period_not_allowed': 'period must be one of: {allowed}.',
  // The CLI (`node strut install:dashboards`, `make:dashboard`): the permissions to grant
  'dashboards.install.permissions':
    "Permissions: a dashboard needs its own permission (make:dashboard gives it dashboards.<name>), and each widget needs <resource>.viewAny, where the resource is the widget's resource option or its model's class name in lowerCamel (Post: post.viewAny).",
  'dashboards.install.team_roles':
    "Team roles: inside a team, '*' doesn't cover these yet ({issue}), so name each one in config/auth.ts, for example for the content dashboard on Post:",
  'dashboards.install.team_data_only':
    'Grant a team role only widgets on team data (models with a tenantId column): on any other model, users included, the numbers cover every team.',
  'dashboards.make.team_roles':
    "Inside a team, '*' doesn't cover {permission} yet ({issue}): name it in config/auth.ts, with <resource>.viewAny for each widget's model (Post: post.viewAny), for example:",
})

/**
 * Fill a message's `{placeholders}`.
 *
 * @example
 * formatMessage('dashboards.issue.period_not_allowed', { allowed: '7d, 30d' }) // 'period must be one of: 7d, 30d.'
 */
export function formatMessage(
  key: string,
  params: Readonly<Record<string, string | number>> = {},
  catalog: MessageCatalog = DASHBOARDS_MESSAGES_EN,
): string {
  const template = catalog[key] ?? DASHBOARDS_MESSAGES_EN[key] ?? key
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  )
}
