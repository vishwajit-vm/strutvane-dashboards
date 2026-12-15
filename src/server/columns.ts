/**
 * Which columns of a model a widget may use, and in which role.
 *
 * The facts come from the framework's schema snapshot through the model (`Model.info()`,
 * `Model.settings()`), the same facts the ORM enforces. A column is **never** usable when it is:
 * - the primary key or the tenant column (grouping by tenant is a cross-tenant report);
 * - `deleted_at` (soft deletes are a scope, not data);
 * - hidden or secret in the schema or on the model, or named like a secret (`password`, `*_token`,
 *   `api_key`, …): aggregating a secret leaks it as surely as returning it (`min(password_hash)` is
 *   a prefix oracle);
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

/** Column names that read as secrets, whatever their kind (mirrors the framework's own rule). */
const SECRET_NAME =
  /(^|_)(password|passwd|secret|token|api_?key|private_?key|salt|hash|otp|pin|ssn|iban|cvv|card_?number)(_|$)/i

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
 * @example
 * widgetColumns(Invoice).get('total')?.role // 'numeric'
 */
export function widgetColumns(model: typeof ModelBase): ReadonlyMap<string, WidgetColumn> {
  const info = model.info()
  const hidden = model.settings().hidden
  const usable = new Map<string, WidgetColumn>()
  for (const column of info.columns.values()) {
    const role = Object.hasOwn(ROLE_BY_KIND, column.kind) ? ROLE_BY_KIND[column.kind] : undefined
    if (role === undefined) continue
    if (column.name === info.primaryKey.name || column.primary === true) continue
    if (column.tenant === true || TENANT_NAMES.has(column.name)) continue
    if (column.name === 'deleted_at') continue
    if (column.hidden === true || column.secret === true || hidden.has(column.name)) continue
    if (SECRET_NAME.test(column.name)) continue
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
