/**
 * The definition API: `defineDashboard` and the widget builders `stat`, `trend` and `table`, used
 * in an app's `app/dashboards/*.ts`.
 *
 * Why definitions are code and not config: a widget names a model class, and the set of columns it
 * may touch is fixed when the app is written, reviewed and type-checked. The client only ever picks
 * a dashboard, a widget and one of the widget's declared periods, so no request can choose a
 * column, an aggregate or a range the developer didn't declare. There is no way to pass SQL.
 *
 * Checks happen in two steps, both reporting a {@link DashboardsDefinitionError} that says how to
 * fix the mistake:
 * 1. **at definition** (where `stat`, `trend`, `table` and `defineDashboard` run, at import): names,
 *    periods, limits and widget shapes. These **throw**: they are mistakes in the code, which show
 *    on the very first run or test, the way a type error does;
 * 2. **at resolution** ({@link resolveWidget}, at boot when the schema is registered, or on first
 *    use): the columns exist on the model and have the right role (numeric for sum/avg/min/max,
 *    date for periods and trends, a groupable column for tables), none is hidden or secret, and a
 *    table's `groupBy` is not unique and not long text. These depend on the database schema,
 *    which changes under the code with every migration, so they are **isolated** instead: the
 *    provider switches that one widget off (absent from the layout, 404 like a widget that doesn't
 *    exist) and reports it with the file and line it was defined at ({@link widgetSource}); the
 *    app, the dashboard and every other widget keep working. `@strutvane/charts` draws the same
 *    line for its metrics.
 *
 * @module
 */
import { isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Permission } from '@strutvane/framework/contracts'
import { type ColumnOf, ModelBase, type TableName } from '@strutvane/framework/database'
import type {
  AggregateFn,
  BucketInterval,
  PeriodSpec,
  TrendChart,
  ValueFormat,
  WidgetDisplay,
  WidgetKind,
} from '../shared/contract.ts'
import {
  coversInterval,
  MAX_BUCKETS,
  maxBucketsFor,
  type Period,
  parsePeriod,
} from '../shared/period.ts'
import { viewAnyPermission } from '../shared/permissions.ts'
import {
  asModel,
  type DashboardModel,
  isInternalModel,
  isSecretName,
  sharedTableProblem,
  uniqueColumns,
  type WidgetColumn,
  widgetColumns,
} from './columns.ts'

/** A definition mistake, found at import, boot or first use. The message says how to fix it. */
export class DashboardsDefinitionError extends Error {
  override readonly name = 'DashboardsDefinitionError'
}

/**
 * The column names of a model class: the generated, typed names when the app has its
 * `.strutvane/types` (so a typo fails to compile), any string for an untyped model.
 */
export type ColumnsOf<TModel> = TModel extends { readonly table: infer TTable extends TableName }
  ? [ColumnOf<TTable>] extends [never]
    ? string
    : ColumnOf<TTable>
  : string

/** What a widget computes: a row count, or a function over one numeric column. */
export type Aggregate<TColumn extends string = string> =
  { readonly fn: 'count' } | { readonly fn: Exclude<AggregateFn, 'count'>; readonly field: TColumn }

/**
 * Count rows.
 *
 * @example
 * stat({ name: 'invoices', label: 'Invoices', model: Invoice, aggregate: count() })
 */
export function count(): { readonly fn: 'count' } {
  return { fn: 'count' }
}

/**
 * Sum a numeric column (exact for integer and decimal columns).
 *
 * @example
 * stat({ name: 'revenue', label: 'Revenue', model: Invoice, aggregate: sum('total') })
 */
export function sum<const TColumn extends string>(
  field: TColumn,
): { readonly fn: 'sum'; readonly field: TColumn } {
  return { fn: 'sum', field }
}

/**
 * Average a numeric column (rows where it is NULL don't count).
 *
 * @example
 * avg('total')
 */
export function avg<const TColumn extends string>(
  field: TColumn,
): { readonly fn: 'avg'; readonly field: TColumn } {
  return { fn: 'avg', field }
}

/**
 * The smallest value of a numeric column.
 *
 * @example
 * min('total')
 */
export function min<const TColumn extends string>(
  field: TColumn,
): { readonly fn: 'min'; readonly field: TColumn } {
  return { fn: 'min', field }
}

/**
 * The largest value of a numeric column.
 *
 * @example
 * max('total')
 */
export function max<const TColumn extends string>(
  field: TColumn,
): { readonly fn: 'max'; readonly field: TColumn } {
  return { fn: 'max', field }
}

/** What every widget declares. */
interface WidgetBase<TModel extends DashboardModel> {
  /** Stable id within the dashboard: lowercase letters, digits and `_`, starting with a letter. */
  readonly name: string
  readonly label: string
  readonly description?: string
  /** The model to read through the query builder (tenant scope, soft deletes, global scopes). */
  readonly model: TModel
  readonly aggregate: Aggregate<ColumnsOf<TModel>>
  /**
   * The permission resource: the actor needs `<resource>.viewAny` (or a non-empty row filter for
   * it), and that row filter is applied. Default: the model's permission name, as the framework
   * names it, from the table (`invoices` → `invoice`, `api_tokens` → `apiToken`; see
   * `permissionNameOf`), so the grants and exclusions written for the CRUD API apply unchanged.
   */
  readonly resource?: string
  /** Grid columns to span, 1–12. Default 3 for stats, 6 for trends and tables. */
  readonly span?: number
  /** A formatting hint for the client. Default `number`. */
  readonly format?: ValueFormat
}

/** A single value, optionally over a rolling period and compared with the period before. */
export interface StatDefinition<TModel extends DashboardModel> extends WidgetBase<TModel> {
  /**
   * The date or timestamp column periods are measured on. Without it the stat is all-time and
   * takes no `periods` or `compare`.
   */
  readonly dateField?: ColumnsOf<TModel>
  /** The periods the client may choose; the first is the default. Needs `dateField`. */
  readonly periods?: readonly PeriodSpec[]
  /** Also compute the previous period of equal length and the relative change. Needs `dateField`. */
  readonly compare?: boolean
}

/** A value per time bucket, every bucket of the window included. */
export interface TrendDefinition<TModel extends DashboardModel> extends WidgetBase<TModel> {
  readonly dateField: ColumnsOf<TModel>
  readonly interval: BucketInterval
  /** The periods the client may choose; the first is the default. */
  readonly periods: readonly PeriodSpec[]
  /** Draw it as a line (default) or as bars (the layout's `display`). */
  readonly chart?: TrendChart
}

/** The top N groups of one column by the aggregate. */
export interface TableDefinition<TModel extends DashboardModel> extends WidgetBase<TModel> {
  /**
   * An enum, boolean, foreign id, integer, decimal or short string (varchar) column whose values repeat
   * (a status, a category, an author's name). Refused, with the reason: a column with a unique
   * index (every group would be one record, a list of its values rather than a summary), long
   * text (`text`), and, as everywhere, ids, the tenant column, hidden and secret columns.
   */
  readonly groupBy: ColumnsOf<TModel>
  /** Rows to return, 1–100. Default 10. */
  readonly limit?: number
  readonly dateField?: ColumnsOf<TModel>
  readonly periods?: readonly PeriodSpec[]
}

/** A checked widget, as the engine and the handler use it (model-agnostic). */
export interface Widget {
  readonly kind: WidgetKind
  /** How a client draws it (`stat`, `line`, `bar` or `table`). */
  readonly display: WidgetDisplay
  readonly name: string
  readonly label: string
  readonly description: string | null
  readonly model: DashboardModel
  readonly resource: string
  readonly fn: AggregateFn
  /** The aggregated column (`undefined` for `count`). */
  readonly field: string | undefined
  readonly dateField: string | undefined
  readonly groupBy: string | undefined
  readonly interval: BucketInterval | undefined
  readonly periods: readonly PeriodSpec[]
  readonly compare: boolean
  readonly limit: number
  readonly span: number
  readonly format: ValueFormat
}

/** A checked dashboard. */
export interface Dashboard {
  readonly name: string
  readonly label: string
  readonly description: string | null
  /** Checked with `PermissionProvider.can(actor, permission)`; deny by default. */
  readonly permission: Permission
  readonly icon: string
  readonly order: number
  readonly widgets: readonly Widget[]
}

/** What {@link defineDashboard} takes. */
export interface DashboardDefinition {
  /** Stable id, used in URLs: lowercase letters, digits, `_` and `-`, starting with a letter. */
  readonly name: string
  readonly label: string
  readonly description?: string
  /**
   * The permission needed to open the dashboard, e.g. `dashboards.sales`. Required: there are no
   * public dashboards (deny by default). Each widget also needs its model's `viewAny`.
   */
  readonly permission: Permission
  /** Sidebar icon name. Default `layout-dashboard`. */
  readonly icon?: string
  /** Sidebar order. Default 100. */
  readonly order?: number
  readonly widgets: readonly Widget[]
}

const DASHBOARD_NAME = /^[a-z][a-z0-9_-]{0,63}$/
const WIDGET_NAME = /^[a-z][a-z0-9_]{0,63}$/
const PERMISSION = /^(\*|[A-Za-z0-9_-]+(\.[A-Za-z0-9_*-]+)+)$/
const RESOURCE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const CLASS_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/

/**
 * Every permission these dashboards check, sorted and without duplicates: each dashboard's
 * `permission` and, for each widget, `<resource>.viewAny`. Inside a team, a role's `*` doesn't
 * cover them yet (vishwajit-vm/strutvane-auth#29), so these are the names to grant a team role by
 * hand. A widget also needs its model's class policy to allow `viewAny`; that is code, not a grant.
 *
 * @example
 * dashboardPermissions(dashboards) // ['dashboards.content', 'post.viewAny']
 */
export function dashboardPermissions(dashboards: readonly Dashboard[]): readonly string[] {
  const names = new Set<string>()
  for (const dashboard of dashboards) {
    names.add(dashboard.permission)
    for (const widget of dashboard.widgets) names.add(viewAnyPermission(widget.resource))
  }
  return Object.freeze([...names].sort())
}

/**
 * The framework's permission name for a model: the resource name of its **table**, as the
 * framework's CRUD API, resource catalog (`ResourceDescription.type`) and role map use it. It is
 * `Model.metadata().model` (singular PascalCase of the table, Laravel's rule) in lowerCamel:
 * `invoices` → `invoice`, `order_items` → `orderItem`, `people` → `person`. It never depends on
 * the class name (`class Bill extends Model('invoices')` is still `invoice`), so the grants written
 * for the model's API (`'invoice.*'`) open its widgets, and `@strutvane/charts` asks for the same
 * name. Earlier versions used the class name (vishwajit-vm/strutvane-dashboards#13).
 *
 * The model must still be a **named class** (`class Invoice extends Model('invoices') {}`),
 * because its class policy is looked up by the class name; a bare `Model('invoices')` is refused.
 * Reads the registered schema, so call it after boot (widgets resolve their default resource on
 * first use, not at import).
 *
 * @example
 * permissionNameOf(Invoice) // 'invoice'
 */
export function permissionNameOf(model: DashboardModel): string {
  const name = asModel(namedModel(model)).metadata().model
  return name.charAt(0).toLowerCase() + name.slice(1)
}

/** Refuse a model that isn't a named class (its policy is found by the class name). */
function namedModel(model: DashboardModel): DashboardModel {
  const runtime = asModel(model)
  const name = runtime.name
  if (
    Object.getPrototypeOf(runtime) === ModelBase ||
    runtime === ModelBase ||
    !CLASS_NAME.test(name)
  )
    throw new DashboardsDefinitionError(
      `model "${name}" must be a named class so its policy can be found: export class Invoice extends Model('invoices') {}.`,
    )
  return model
}

/**
 * A widget's `resource` as a lazy, memoized property: an explicit `resource` is checked at
 * definition, the default ({@link permissionNameOf}) is read from the schema on first use,
 * because widgets are defined at import, before the app registers its schema.
 */
function lazyResource(explicit: string | undefined, model: DashboardModel): PropertyDescriptor {
  let cached = explicit
  return {
    enumerable: true,
    get(): string {
      cached ??= permissionNameOf(model)
      return cached
    },
  }
}

/** Copy `base` (keeping its lazy `resource` getter) and add `extra`; spreading would call it. */
function extend(base: WidgetCore, extra: Omit<Widget, keyof WidgetCore>): Widget {
  return Object.defineProperties(
    {},
    { ...Object.getOwnPropertyDescriptors(base), ...Object.getOwnPropertyDescriptors(extra) },
  ) as Widget
}
const AGGREGATES: readonly string[] = ['count', 'sum', 'avg', 'min', 'max']
const INTERVALS: readonly string[] = ['hour', 'day', 'week', 'month']
const FORMATS: readonly string[] = ['number', 'currency', 'percent']
const MAX_PERIODS = 12
const MAX_WIDGETS = 50
const MAX_LIMIT = 100

function fail(where: string, message: string): never {
  throw new DashboardsDefinitionError(`${where}: ${message}`)
}

function checkText(where: string, name: string, value: unknown, max = 200): void {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max)
    fail(where, `${name} must be a non-empty string of at most ${max} characters.`)
}

function checkPeriods(where: string, periods: readonly string[]): readonly PeriodSpec[] {
  if (!Array.isArray(periods) || periods.length === 0 || periods.length > MAX_PERIODS)
    fail(where, `periods must list 1 to ${MAX_PERIODS} periods such as '7d', '30d', '12m'.`)
  const seen = new Set<string>()
  for (const spec of periods) {
    if (typeof spec !== 'string' || parsePeriod(spec) === undefined)
      fail(
        where,
        `"${String(spec)}" is not a period. Use a whole number and h, d, w, m or y (e.g. '30d'), at most ten years.`,
      )
    if (seen.has(spec)) fail(where, `period "${spec}" is listed twice.`)
    seen.add(spec)
  }
  return Object.freeze([...periods]) as readonly PeriodSpec[]
}

function checkWhole(where: string, name: string, value: number, low: number, high: number): number {
  if (!Number.isInteger(value) || value < low || value > high)
    fail(where, `${name} must be a whole number from ${low} to ${high}.`)
  return value
}

function checkColumnName(where: string, name: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') fail(where, `${name} must be a column name.`)
  return value
}

type WidgetCore = Omit<
  Widget,
  'display' | 'dateField' | 'groupBy' | 'interval' | 'periods' | 'compare' | 'limit'
>

function baseOf<TModel extends DashboardModel>(
  kind: WidgetKind,
  def: WidgetBase<TModel>,
): WidgetCore {
  const where = `widget "${String(def.name)}"`
  if (typeof def.name !== 'string' || !WIDGET_NAME.test(def.name))
    fail(where, 'name must be lowercase letters, digits and _, starting with a letter (max 64).')
  checkText(where, 'label', def.label)
  if (def.description !== undefined) checkText(where, 'description', def.description, 500)
  // The model is part of the shape: refuse a non-model here even when `resource` is given, so the
  // schema check at boot only ever meets real models.
  asModel(def.model)
  if (def.resource === undefined) namedModel(def.model)
  else if (!RESOURCE.test(def.resource))
    fail(where, `resource "${def.resource}" must be letters, digits, _ and - (max 64).`)
  const aggregate: Aggregate = def.aggregate
  if (typeof aggregate !== 'object' || aggregate === null || !AGGREGATES.includes(aggregate.fn))
    fail(where, 'aggregate must be count(), sum(field), avg(field), min(field) or max(field).')
  const field =
    aggregate.fn === 'count'
      ? undefined
      : checkColumnName(where, `${aggregate.fn}() field`, aggregate.field)
  const format = def.format ?? 'number'
  if (!FORMATS.includes(format)) fail(where, 'format must be number, currency or percent.')
  const core: Omit<WidgetCore, 'resource'> = {
    kind,
    name: def.name,
    label: def.label,
    description: def.description ?? null,
    model: def.model,
    fn: aggregate.fn,
    field,
    span: checkWhole(where, 'span', def.span ?? (kind === 'stat' ? 3 : 6), 1, 12),
    format,
  }
  return Object.defineProperty(
    core,
    'resource',
    lazyResource(def.resource, def.model),
  ) as WidgetCore
}

/**
 * A stat card: one number, optionally over a rolling period with a comparison to the period
 * before ("Revenue, last 30 days: 12,400, +8%").
 *
 * @example
 * stat({ name: 'revenue', label: 'Revenue', model: Invoice, aggregate: sum('total'),
 *   dateField: 'issued_on', periods: ['30d', '7d'], compare: true, format: 'currency' })
 */
export function stat<TModel extends DashboardModel>(def: StatDefinition<TModel>): Widget {
  const base = baseOf('stat', def)
  const where = `widget "${base.name}"`
  if (def.dateField === undefined && (def.periods !== undefined || def.compare === true))
    fail(where, 'periods and compare need a dateField (the column periods are measured on).')
  const dateField =
    def.dateField === undefined ? undefined : checkColumnName(where, 'dateField', def.dateField)
  const periods = dateField === undefined ? [] : checkPeriods(where, def.periods ?? ['30d'])
  return located(
    Object.freeze(
      extend(base, {
        display: 'stat',
        dateField,
        groupBy: undefined,
        interval: undefined,
        periods,
        compare: def.compare === true,
        limit: 1,
      }),
    ),
    stat,
  )
}

/**
 * A trend: the aggregate per hour, day, week or month, every bucket included (empty ones as 0
 * for counts and sums, `null` for avg/min/max).
 *
 * @example
 * trend({ name: 'signups', label: 'Sign-ups', model: User, aggregate: count(),
 *   dateField: 'created_at', interval: 'day', periods: ['30d', '90d'], chart: 'bar' })
 */
export function trend<TModel extends DashboardModel>(def: TrendDefinition<TModel>): Widget {
  const base = baseOf('trend', def)
  const where = `widget "${base.name}"`
  if (!INTERVALS.includes(def.interval)) fail(where, 'interval must be hour, day, week or month.')
  const chart = def.chart ?? 'line'
  if (chart !== 'line' && chart !== 'bar') fail(where, "chart must be 'line' or 'bar'.")
  const dateField = checkColumnName(where, 'dateField', def.dateField)
  const periods = checkPeriods(where, def.periods)
  for (const spec of periods) {
    const period = parsePeriod(spec) as Period
    if (!coversInterval(period, def.interval))
      fail(where, `period "${spec}" is shorter than one ${def.interval}.`)
    if (maxBucketsFor(period, def.interval) > MAX_BUCKETS)
      fail(
        where,
        `period "${spec}" by ${def.interval} could draw more than ${MAX_BUCKETS} buckets. Use a larger interval or a shorter period.`,
      )
  }
  return located(
    Object.freeze(
      extend(base, {
        display: chart,
        dateField,
        groupBy: undefined,
        interval: def.interval,
        periods,
        compare: false,
        limit: 0,
      }),
    ),
    trend,
  )
}

/**
 * A top-N table: the `limit` groups of `groupBy` with the largest aggregate.
 *
 * @example
 * table({ name: 'by_status', label: 'Invoices by status', model: Invoice, aggregate: count(),
 *   groupBy: 'status', limit: 5 })
 */
export function table<TModel extends DashboardModel>(def: TableDefinition<TModel>): Widget {
  const base = baseOf('table', def)
  const where = `widget "${base.name}"`
  const groupBy = checkColumnName(where, 'groupBy', def.groupBy)
  if (def.dateField === undefined && def.periods !== undefined)
    fail(where, 'periods need a dateField (the column periods are measured on).')
  const dateField =
    def.dateField === undefined ? undefined : checkColumnName(where, 'dateField', def.dateField)
  const periods = dateField === undefined ? [] : checkPeriods(where, def.periods ?? ['30d'])
  return located(
    Object.freeze(
      extend(base, {
        display: 'table',
        dateField,
        groupBy,
        interval: undefined,
        periods,
        compare: false,
        limit: checkWhole(where, 'limit', def.limit ?? 10, 1, MAX_LIMIT),
      }),
    ),
    table,
  )
}

/** Where each widget was defined (`file:line:column`), for boot reports. */
const definedAt = new WeakMap<Widget, string>()

/** Record where `widget` was defined: the caller of `builder` (`stat`, `trend` or `table`). */
function located(widget: Widget, builder: (...args: never[]) => unknown): Widget {
  const source = callerLocation(builder)
  if (source !== undefined) definedAt.set(widget, source)
  return widget
}

/**
 * Where a widget was defined (`app/dashboards/content.ts:12:5`), for the reports of a widget that
 * was switched off, or `undefined` when the runtime gave no stack (`Error.stackTraceLimit = 0`).
 *
 * @example
 * widgetSource(revenue) // 'app/dashboards/sales.ts:8:5'
 */
export function widgetSource(widget: Widget): string | undefined {
  return definedAt.get(widget)
}

/**
 * The caller of `builder` as `file:line:column`, relative to the working directory when inside
 * it. Read from a captured stack (V8), never from user input.
 */
function callerLocation(builder: (...args: never[]) => unknown): string | undefined {
  const holder: { stack?: unknown } = {}
  try {
    Error.captureStackTrace(holder, builder)
  } catch {
    return undefined
  }
  // A global Error.prepareStackTrace (some tracing tools) may make the stack anything: a widget
  // must never fail to define because of it.
  if (typeof holder.stack !== 'string') return undefined
  const frame = holder.stack.split('\n')[1]?.trim()
  if (frame === undefined) return undefined
  const match = /\(?((?:file:\/\/|\/|[A-Za-z]:[\\/])[^()]*?):(\d+):(\d+)\)?$/.exec(frame)
  if (match === null) return undefined
  const [, raw = '', line = '', column = ''] = match
  let file = raw
  try {
    if (raw.startsWith('file://')) file = fileURLToPath(raw)
  } catch {
    return undefined
  }
  // Relative to the app when inside it; otherwise only the last two path parts, so logs never
  // carry a home directory or a server's layout.
  const inside = relative(process.cwd(), file)
  const outside = inside === '' || inside.startsWith('..') || isAbsolute(inside)
  const shown = outside ? `…/${file.replaceAll('\\', '/').split('/').slice(-2).join('/')}` : inside
  return `${shown.replaceAll('\\', '/')}:${line}:${column}`
}

/**
 * Declare a dashboard. Throws {@link DashboardsDefinitionError} on any mistake, naming it.
 *
 * @example
 * export default defineDashboard({
 *   name: 'sales', label: 'Sales', permission: 'dashboards.sales',
 *   widgets: [stat({ name: 'invoices', label: 'Invoices', model: Invoice, aggregate: count() })],
 * })
 */
export function defineDashboard(def: DashboardDefinition): Dashboard {
  const where = `dashboard "${String(def.name)}"`
  if (typeof def.name !== 'string' || !DASHBOARD_NAME.test(def.name))
    fail(where, 'name must be lowercase letters, digits, _ and -, starting with a letter (max 64).')
  checkText(where, 'label', def.label)
  if (def.description !== undefined) checkText(where, 'description', def.description, 500)
  if (typeof def.permission !== 'string' || !PERMISSION.test(def.permission))
    fail(
      where,
      'permission must look like "dashboards.sales" (a permission your PermissionProvider grants).',
    )
  if (def.icon !== undefined) checkText(where, 'icon', def.icon, 64)
  const order = checkWhole(where, 'order', def.order ?? 100, -100_000, 100_000)
  if (!Array.isArray(def.widgets) || def.widgets.length > MAX_WIDGETS)
    fail(where, `widgets must be a list of at most ${MAX_WIDGETS} widgets.`)
  const names = new Set<string>()
  for (const widget of def.widgets) {
    if (names.has(widget.name)) fail(where, `two widgets are named "${widget.name}".`)
    names.add(widget.name)
  }
  return Object.freeze({
    name: def.name,
    label: def.label,
    description: def.description ?? null,
    permission: def.permission,
    icon: def.icon ?? 'layout-dashboard',
    order,
    widgets: Object.freeze([...def.widgets]),
  })
}

/**
 * Check a list of dashboards as one app's set: names must be unique.
 *
 * @example
 * checkDashboards([sales, support])
 */
export function checkDashboards(dashboards: readonly Dashboard[]): void {
  const names = new Set<string>()
  for (const dashboard of dashboards) {
    if (names.has(dashboard.name))
      throw new DashboardsDefinitionError(`Two dashboards are named "${dashboard.name}".`)
    names.add(dashboard.name)
  }
}

/** A widget with its columns checked against the schema. */
export interface ResolvedWidget {
  readonly widget: Widget
  readonly field: WidgetColumn | undefined
  readonly dateField: WidgetColumn | undefined
  readonly groupBy: WidgetColumn | undefined
  /** Every column the widget reads (for the readable-fields check). */
  readonly columns: readonly string[]
}

/**
 * Resolved widgets, each with the schema facts it was checked against (`Model.info()`, which the
 * framework derives once per registered snapshot): a schema registered again (watch mode after a
 * migration) re-checks every widget, so a column that became hidden or secret stops being usable
 * without a restart.
 */
const resolvedWidgets = new WeakMap<
  Widget,
  {
    readonly schema: object
    readonly tenancy: boolean | undefined
    readonly resolved: ResolvedWidget
  }
>()

/**
 * What {@link resolveWidget} needs to know about the app.
 *
 * @example
 * const options: ResolveOptions = { tenancy: true }
 */
export interface ResolveOptions {
  /** Is tenancy on? `undefined` when unknown (then `users` is refused: fail closed). */
  readonly tenancy?: boolean | undefined
}

/** Column kinds that are long text: nothing to sum, bucket or group by. */
const LONG_TEXT_KINDS: ReadonlySet<string> = new Set(['text'])

/**
 * The column `name` of the widget's model when it can play one of `roles` (and, for a grouping,
 * isn't unique); otherwise a definition error that says why and lists only the columns that can
 * (never hidden or secret ones, which are never named).
 */
function pick(
  widget: Widget,
  model: typeof ModelBase,
  columns: ReadonlyMap<string, WidgetColumn>,
  name: string,
  roles: readonly WidgetColumn['role'][],
  what: string,
  unique?: () => ReadonlySet<string>,
): WidgetColumn {
  // A grouping (`unique` given) never takes a double: its values are near-unique and inexact, so
  // the framework doesn't group by them either (RFC-0014 groupable kinds).
  const fits = (c: WidgetColumn): boolean =>
    roles.includes(c.role) &&
    (unique === undefined || (c.kind !== 'double' && !unique().has(c.name)))
  const found = columns.get(name)
  if (found !== undefined && fits(found)) return found
  const fitting = [...columns.values()].filter(fits).map((c) => c.name)
  const usable = `Usable: ${fitting.length === 0 ? '(none)' : fitting.join(', ')}.`
  const where = `widget "${widget.name}"`
  if (found !== undefined && roles.includes(found.role) && found.kind === 'double')
    throw new DashboardsDefinitionError(
      `${where}: "${name}" is a double (floating point): its values rarely repeat and aren't exact, so it can't be a group. Group by a decimal, an integer or a category. ${usable}`,
    )
  if (found !== undefined && roles.includes(found.role))
    throw new DashboardsDefinitionError(
      `${where}: "${name}" is unique in ${model.table}, so every group would be one record: a list of its values (every one of them, e.g. every e-mail address), not a summary. Group by a column whose values repeat (a status, a category, a name, a related record). ${usable}`,
    )
  // Say why a long-text column is refused. Only for columns dashboards would otherwise show: a
  // hidden or secret column is never named, not even to say it exists.
  const schema = found === undefined ? model.info().columns.get(name) : undefined
  const longText =
    schema !== undefined &&
    LONG_TEXT_KINDS.has(schema.kind) &&
    schema.hidden !== true &&
    schema.secret !== true &&
    !model.settings().hidden.has(name) &&
    !isSecretName(name) &&
    !model.metadata().fields.some((field) => field.name === name && field.hidden)
      ? ` "${name}" is long text, which can't be summed, bucketed or grouped.`
      : ''
  throw new DashboardsDefinitionError(
    `${where}: "${name}" is not ${what} of ${model.table}.${longText} ${usable} Hidden, secret, id, tenant and long-text columns are never usable.`,
  )
}

/** The token of a widget whose model has no schema facts yet (not registered, or not a model). */
const NO_SCHEMA: object = Object.freeze({})

/**
 * What a widget's check depends on: its model's schema facts (`Model.info()`, the same object
 * until a schema is registered again), or one shared token when they can't be read. The handler
 * keys a switched-off widget by it, so a broken widget is re-checked (and logged) once per
 * schema, not once per request. Same approach as `@strutvane/charts`' `schemaToken`.
 *
 * @example
 * widgetSchemaToken(revenue) === widgetSchemaToken(revenue) // true until registerSchema() runs again
 */
export function widgetSchemaToken(widget: Widget): object {
  try {
    return asModel(widget.model).info()
  } catch {
    return NO_SCHEMA
  }
}

/**
 * Check a widget's columns against the model's schema (memoised). Needs the schema registered,
 * so the provider calls it at boot and the handler on first use.
 *
 * @throws DashboardsDefinitionError when a column is unknown, can't play its role, or is a unique
 *   or long-text `groupBy`; the message says why and lists only the usable columns. The provider
 *   and the handler switch such a widget off instead of failing the boot or the dashboard.
 *
 * `options.tenancy` says whether the app runs with tenancy on; it decides whether `users` (shared
 * by every tenant in the skeleton) may be read. Unknown (omitted) fails closed for `users` only.
 *
 * @example
 * resolveWidget(revenue).field?.kind // 'decimal'
 * resolveWidget(newUsers, { tenancy: false }) // a widget on `users` in a single-tenant app
 */
export function resolveWidget(widget: Widget, options: ResolveOptions = {}): ResolvedWidget {
  const model = asModel(widget.model)
  const schema = model.info()
  const tenancy = options.tenancy
  const cached = resolvedWidgets.get(widget)
  if (cached !== undefined && cached.schema === schema && cached.tenancy === tenancy)
    return cached.resolved
  if (isInternalModel(model))
    throw new DashboardsDefinitionError(
      `widget "${widget.name}": ${model.table} is an internal table (framework or identity bookkeeping, such as sessions or tokens). Dashboards never read internal tables: use an app table instead.`,
    )
  const shared = sharedTableProblem(model, tenancy)
  if (shared !== undefined)
    throw new DashboardsDefinitionError(`widget "${widget.name}": ${shared}`)
  const columns = widgetColumns(model)
  let unique: ReadonlySet<string> | undefined
  // Read lazily: only a table needs it, and the metadata is derived from the whole schema.
  const uniqueOnce = (): ReadonlySet<string> => {
    unique ??= uniqueColumns(model)
    return unique
  }
  const field =
    widget.field === undefined
      ? undefined
      : pick(widget, model, columns, widget.field, ['numeric'], 'a numeric column')
  const dateField =
    widget.dateField === undefined
      ? undefined
      : pick(widget, model, columns, widget.dateField, ['date'], 'a date or timestamp column')
  const groupBy =
    widget.groupBy === undefined
      ? undefined
      : pick(
          widget,
          model,
          columns,
          widget.groupBy,
          ['category', 'relation', 'label', 'numeric'],
          'a column that can be grouped (an enum, boolean, foreign id, integer, decimal or short string)',
          uniqueOnce,
        )
  const names = new Set<string>()
  for (const c of [field, dateField, groupBy]) if (c !== undefined) names.add(c.name)
  const out: ResolvedWidget = Object.freeze({
    widget,
    field,
    dateField,
    groupBy,
    columns: Object.freeze([...names]),
  })
  resolvedWidgets.set(widget, { schema, tenancy, resolved: out })
  return out
}
