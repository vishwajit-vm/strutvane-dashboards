/**
 * Which columns of a model a widget may use, and in which role.
 *
 * The facts come from the framework's schema snapshot through the model (`Model.info()`,
 * `Model.settings()`), the same facts the ORM enforces. A column is **never** usable when it is:
 * - the primary key or the tenant column (grouping by tenant is a cross-tenant report);
 * - `deleted_at` (soft deletes are a scope, not data);
 * - kept out of API output by the framework: `Model.metadata()` marks it hidden (`.hidden()`,
 *   `.secret()`, the model's `hidden`, or a name the framework treats as sensitive). This is the
 *   first layer, so dashboards can't drift from the framework's rule;
 * - named like a secret by dashboards' own, broader list (`password`, `*_token`, `api_key`,
 *   `access_key`, `passcode`, `*_digest`, …), the second layer: aggregating a secret leaks it as
 *   surely as returning it (`min(password_hash)` is a prefix oracle);
 * - `@strutvane/auth`'s bookkeeping (`two_factor_*`, `current_team_id`; {@link isAuthBookkeeping});
 * - free text (`text`, long text), JSON, slugs and UUIDs (no meaningful aggregate or grouping).
 *
 * A table may also not be **grouped by a unique column** (see {@link uniqueColumns}): every group
 * would be one record, which is a listing of that column (every e-mail address, say), not a
 * summary. `define.ts` refuses it with the reason.
 *
 * The rule mirrors `@strutvane/charts` by design, but is written here: add-ons never import each
 * other (integration map §1). Both should move to a framework helper (RFC "Framework gaps").
 *
 * @module
 */
import { ModelBase } from '@strutvane/framework/database'

/** How a column can take part in a widget. */
export type ColumnRole = 'numeric' | 'date' | 'category' | 'relation' | 'label'

/**
 * One usable column and the facts the engine needs about it.
 *
 * @example
 * const total: WidgetColumn = { name: 'total', role: 'numeric', kind: 'decimal', scale: 2 }
 */
export interface WidgetColumn {
  readonly name: string
  readonly role: ColumnRole
  /** The framework column kind (`decimal`, `timestamp`, `enum`, …). */
  readonly kind: string
  /** Digits after the decimal point for decimals; 0 otherwise. */
  readonly scale: number
}

/**
 * Any class made with the framework's `Model(…)`. Typed loosely on purpose (each app model has its
 * own generated type); {@link asModel} checks the real thing at runtime.
 *
 * @example
 * const model: DashboardModel = Invoice
 */
export interface DashboardModel {
  readonly name: string
  readonly prototype: object
}

/**
 * The framework model class behind a {@link DashboardModel}, or a descriptive error. The check is
 * the class chain, so an object that merely looks like a model is refused.
 *
 * @example
 * const runtime = asModel(Invoice)
 */
export function asModel(model: DashboardModel): typeof ModelBase {
  const value: unknown = model
  if (
    typeof value === 'function' &&
    (value === ModelBase || value.prototype instanceof ModelBase) &&
    typeof Reflect.get(value, 'table') === 'string'
  )
    return value as typeof ModelBase
  throw new TypeError(
    `${String(Reflect.get(model, 'name'))} is not a Strutvane model. Pass a class made with Model('table') from @strutvane/framework/database.`,
  )
}

/**
 * Column names that read as secrets, whatever their kind. A second layer only: the first is the
 * framework's own verdict ({@link widgetColumns} drops every column the model's resource metadata
 * marks hidden, which covers the framework's sensitive names and suffixes whatever this list
 * says). It matches any `_`-separated part, so it is broader than the framework's suffix rule
 * (`door_passcode`, `aws_access_key`, `webhook_signing_key`, `token_digest`).
 */
const SECRET_NAME =
  /(^|_)(password|passwd|passcode|secret|token|api_?key|apikey|private_?key|secret_?key|access_?key|signing_?key|encryption_?key|recovery_?codes?|salt|hash|digest|otp|pin|ssn|iban|cvv|card_?number)(_|$)/i

/**
 * Does `name` read as a secret (the local layer of the secret rule)?
 *
 * @example
 * isSecretName('webhook_signing_key') // true
 * isSecretName('display_name') // false
 */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name)
}

/**
 * Internal tables a dashboard may still read: `users`. The framework flags it internal (it is an
 * identity table, never served by an auto controller), but "new users per week" is a core admin
 * number, and the app owns its access rule: `app/policies/user.policy.ts`, which lets nobody list
 * users until the developer writes `viewAny`/`viewScope` there (README, "A dashboard on users").
 * Its secrets (`password`, `remember_token`, …) and auth's bookkeeping ({@link isAuthBookkeeping})
 * are never usable. Only while its rows belong to one tenant, or tenancy is off
 * ({@link sharedTableProblem}): the skeleton's `users` is shared by every team (`global`), so with
 * tenancy on a count of it would count other tenants' people.
 */
const READABLE_INTERNAL_TABLES: ReadonlySet<string> = new Set(['users'])

/**
 * Is `model`'s table framework or identity bookkeeping (sessions, tokens, roles, recovery
 * codes…) that dashboards never read? The framework flags such tables `internal` in their
 * resource metadata and never serves them from an auto controller. `users` is the one exception
 * (see {@link READABLE_INTERNAL_TABLES}).
 *
 * @example
 * isInternalModel(asModel(Session)) // true
 * isInternalModel(asModel(User)) // false: readable through the app's UserPolicy
 */
export function isInternalModel(model: typeof ModelBase): boolean {
  return model.metadata().internal === true && !READABLE_INTERNAL_TABLES.has(model.table)
}

/**
 * Why a readable internal table (`users`) can't be used by a widget in this app, or `undefined`
 * when it can: its rows belong to one tenant (`t.tenant()`), or tenancy is known to be off.
 * Tables that are not readable internal tables are not judged here.
 *
 * `tenancy` is what the app runs with: `true` (on), `false` (off), or `undefined` when the caller
 * couldn't tell (a handler built without the provider), which fails closed.
 *
 * @example
 * sharedTableProblem(asModel(User), true) // 'users is shared by every tenant …'
 * sharedTableProblem(asModel(User), false) // undefined
 */
export function sharedTableProblem(
  model: typeof ModelBase,
  tenancy: boolean | undefined,
): string | undefined {
  if (!READABLE_INTERNAL_TABLES.has(model.table)) return undefined
  if (model.metadata().tenant !== undefined || tenancy === false) return undefined
  return tenancy === true
    ? `${model.table} is shared by every tenant (it has no tenant column) and tenancy is on, so a widget on it would count other tenants' records. Use a table whose rows belong to the tenant (team members, say).`
    : `${model.table} is shared by every tenant (it has no tenant column), and dashboards was not told whether tenancy is on. Pass \`tenancy\` to createDashboardsHandler (the provider does this for you).`
}

/**
 * Is `name` one of `@strutvane/auth`'s bookkeeping columns: the two-factor state
 * (`two_factor_secret`, `two_factor_confirmed_at`, `two_factor_last_step`, any `two_factor_*`) or
 * the signed-in team (`current_team_id`)? They describe how people sign in, not the app's data,
 * so no widget may sum, bucket or group by them, on any table. (`*_secret`, recovery codes and
 * tokens are refused as secrets already.)
 *
 * @example
 * isAuthBookkeeping('two_factor_confirmed_at') // true
 * isAuthBookkeeping('confirmed_at') // false
 */
export function isAuthBookkeeping(name: string): boolean {
  return AUTH_BOOKKEEPING.test(name)
}

const AUTH_BOOKKEEPING = /^(two_factor_.*|current_team_id)$/i

const ROLE_BY_KIND: Readonly<Record<string, ColumnRole>> = Object.freeze({
  integer: 'numeric',
  bigInteger: 'numeric',
  decimal: 'numeric',
  double: 'numeric',
  date: 'date',
  timestamp: 'date',
  enum: 'category',
  boolean: 'category',
  foreignId: 'relation',
  string: 'label',
})

/** Names treated as tenant columns even when the snapshot doesn't flag them. */
const TENANT_NAMES: ReadonlySet<string> = new Set(['tenant_id', 'team_id'])

/**
 * Every column of `model` a widget may use, by name. Columns not listed here don't exist as far
 * as dashboards are concerned (error messages list only these).
 *
 * Failure: when the framework can't build the model's metadata (a broken relation declaration),
 * this throws, and the widget is unavailable (fail closed).
 *
 * @example
 * widgetColumns(Invoice).get('total')?.role // 'numeric'
 */
export function widgetColumns(model: typeof ModelBase): ReadonlyMap<string, WidgetColumn> {
  const info = model.info()
  const hidden = new Set(model.settings().hidden)
  for (const field of model.metadata().fields) if (field.hidden) hidden.add(field.name)
  const usable = new Map<string, WidgetColumn>()
  for (const column of info.columns.values()) {
    const role = Object.hasOwn(ROLE_BY_KIND, column.kind) ? ROLE_BY_KIND[column.kind] : undefined
    if (role === undefined) continue
    if (column.name === info.primaryKey.name || column.primary === true) continue
    if (column.tenant === true || TENANT_NAMES.has(column.name)) continue
    if (column.name === 'deleted_at') continue
    if (column.hidden === true || column.secret === true || hidden.has(column.name)) continue
    if (isSecretName(column.name) || isAuthBookkeeping(column.name)) continue
    usable.set(column.name, {
      name: column.name,
      role,
      kind: column.kind,
      scale: column.kind === 'decimal' ? (column.scale ?? 2) : 0,
    })
  }
  return usable
}

/**
 * The columns of `model` that hold a different value in every row: covered by a single-column
 * unique index (per tenant in a tenant table), as the framework's resource metadata reports them.
 * Grouping by one gives one group per record: a list of its values, not a chart.
 *
 * @example
 * uniqueColumns(asModel(User)).has('email') // true
 */
export function uniqueColumns(model: typeof ModelBase): ReadonlySet<string> {
  const unique = new Set<string>()
  for (const field of model.metadata().fields) if (field.unique) unique.add(field.name)
  return unique
}
