/**
 * The aggregate engine: a resolved widget, a period and the caller's scope in; a
 * {@link WidgetData} out.
 *
 * **Every read goes through the framework's query builder** (`Model.query()`), so the framework's
 * guarantees apply unchanged, with no SQL written here:
 * - the tenant scope (ADR-0007: `tenant_id = <active tenant>` checked by the ORM before it renders,
 *   PostgreSQL RLS as the second layer), soft deletes and the model's global scopes;
 * - the row filter (the class policy's list scope AND the PermissionProvider's `viewAny` filter),
 *   bound with `wherePolicy` (ADR-0008: two-valued, NULL-safe), so a widget never counts a row
 *   the list endpoint would not show;
 * - the period bounds, bound as values through `filter()` (checked against the schema).
 *
 * **Aggregates run in the database** (framework 0.5 `aggregate()`, RFC-0014), in one statement per
 * window: a stat is one ungrouped `aggregate()` (a count stays `count()`), a trend groups by
 * `bucket(dateField, interval)` (UTC, weeks from Monday, exactly as `shared/period.ts` buckets),
 * and a table groups by its column. The scopes above are in the same statement's WHERE (RFC-0014
 * invariant S), so they apply before grouping. Each group's partials (rows, non-NULL values, and
 * the exact sum, min or max) become an {@link Accumulator} (`Accumulator.fromPartial`) and go
 * through `resultOf`, as rows did, so the answers are the same as aggregating the rows here.
 * A table fetches every group (at most `maxGroups`, default {@link DEFAULT_MAX_GROUPS}; more is
 * refused with `payload_too_large`, never truncated) and ranks them here: a SQL top N can't order
 * by an exact average, and its tie-break would follow the column's collation.
 *
 * **Rows are still read** (bounded by `maxRows`, refused above it) when SQL can't give the same
 * answer:
 * - the policy's `view(user, record)` reads the record: it is asked per row, as the CRUD API's
 *   `index` does, and a database can't run it;
 * - a table grouped by a string column on MySQL or MariaDB: their default collations are case- and
 *   accent-insensitive, so `GROUP BY` would merge "Ada", "ada" and "Adá";
 * - the framework refuses the aggregate (`not_aggregatable`, before any statement: today an exact
 *   `sum`/`avg` of a decimal with more than 15 digits on SQLite).
 *
 * Cancellation: `scope.signal` (aborted when the request's time runs out) goes to `withSignal()`,
 * so a running statement is stopped, and no further one starts.
 *
 * @module
 */
import type { Actor, QueryFilter } from '@strutvane/framework/contracts'
import {
  AggregateTooManyGroupsError,
  type BucketUnit,
  bucket,
  count,
  isMysqlFamily,
  type ModelBase,
  max,
  min,
  OrmUsageError,
  sum,
} from '@strutvane/framework/database'
import type {
  BucketInterval,
  PeriodSpec,
  StatData,
  TableData,
  TableRow,
  TrendData,
  WidgetData,
  WindowInfo,
} from '../shared/contract.ts'
import { WIRE_VERSION } from '../shared/contract.ts'
import {
  bucketStarts,
  type Period,
  parsePeriod,
  previousWindow,
  startOfBucket,
  statWindow,
  type TimeWindow,
  trendWindow,
} from '../shared/period.ts'
import { asModel, type WidgetColumn } from './columns.ts'
import type { ResolvedWidget } from './define.ts'
import { Accumulator, resultOf } from './numbers.ts'
import { DashboardsProblem } from './problems.ts'

/**
 * The most rows one widget reads by default where rows are still read (config `maxRows` changes
 * it; see the module comment).
 */
export const DEFAULT_MAX_ROWS = 20_000

/** The most groups one table widget may have by default (config `maxGroups` changes it). */
export const DEFAULT_MAX_GROUPS = 10_000

/** The largest `maxGroups` the framework accepts (`aggregate()` refuses more). */
export const MAX_GROUPS_LIMIT = 1_000_000

/**
 * Count trends up to this many buckets used to run one `COUNT(*)` per bucket.
 *
 * @deprecated Unused since every trend is one grouped `aggregate()` statement; removed in a later
 * minor.
 */
export const PER_BUCKET_COUNT_LIMIT = 62

/**
 * Who is asking, the row filter their permission allows, and the limits.
 *
 * @example
 * const scope: EngineScope = { actor, filter: { op: 'true' }, maxRows: 20_000, now: new Date() }
 */
export interface EngineScope {
  readonly actor: Actor | null
  /** The row filter: the class policy's list scope AND the PermissionProvider's `viewAny` filter. */
  readonly filter: QueryFilter
  /** The policy's per-row `view`, when it reads the record. */
  readonly view?: ((row: object) => Promise<boolean>) | undefined
  /** The most rows read where rows are still read (see the module comment). */
  readonly maxRows: number
  /** The most groups a table may have. Default {@link DEFAULT_MAX_GROUPS}. */
  readonly maxGroups?: number
  readonly now: Date
  /** Aborts when the request's time runs out: the running statement stops, no further one starts. */
  readonly signal?: AbortSignal
}

type Query = ReturnType<typeof ModelBase.query>

/**
 * Compute one widget for one period (`undefined` for widgets without periods). Throws
 * {@link DashboardsProblem} `payload_too_large` above `maxGroups` groups (or `maxRows` rows where
 * rows are read); any other error (tenancy, a broken policy, a cancelled request) propagates for
 * the handler to map.
 *
 * @example
 * const data = await computeWidget('sales', resolveWidget(revenue), '30d', scope)
 */
export async function computeWidget(
  dashboard: string,
  resolved: ResolvedWidget,
  periodSpec: PeriodSpec | undefined,
  scope: EngineScope,
): Promise<WidgetData> {
  const widget = resolved.widget
  const period = periodSpec === undefined ? undefined : parsePeriod(periodSpec)
  const base = {
    version: WIRE_VERSION,
    dashboard,
    widget: widget.name,
    fn: widget.fn,
    period: periodSpec ?? null,
    computedAt: scope.now.toISOString(),
  } as const
  switch (widget.kind) {
    case 'stat':
      return computeStat(resolved, period, scope, base)
    case 'trend':
      return computeTrend(resolved, period, scope, base)
    case 'table':
      return computeTable(resolved, period, scope, base)
  }
}

type Base = Pick<StatData, 'version' | 'dashboard' | 'widget' | 'fn' | 'period' | 'computedAt'>

async function computeStat(
  resolved: ResolvedWidget,
  period: Period | undefined,
  scope: EngineScope,
  base: Base,
): Promise<StatData> {
  const window = period === undefined ? undefined : statWindow(scope.now, period)
  const value = await aggregateOver(resolved, window, scope)
  let previous: number | null = null
  let before: TimeWindow | undefined
  if (resolved.widget.compare && window !== undefined && period !== undefined) {
    before = previousWindow(window, period)
    previous = await aggregateOver(resolved, before, scope)
  }
  const change =
    previous === null || value === null || previous === 0
      ? null
      : (value - previous) / Math.abs(previous)
  return {
    ...base,
    kind: 'stat',
    window: info(window),
    value,
    previous,
    previousWindow: info(before),
    change,
  }
}

async function computeTrend(
  resolved: ResolvedWidget,
  period: Period | undefined,
  scope: EngineScope,
  base: Base,
): Promise<TrendData> {
  const widget = resolved.widget
  const interval = widget.interval
  const dateField = resolved.dateField
  if (period === undefined || interval === undefined || dateField === undefined)
    throw new TypeError(`widget "${widget.name}" is a trend without a period or date column.`)
  const window = trendWindow(scope.now, period, interval)
  const starts = bucketStarts(window.from, window.to, interval)
  const keys = starts.map((start) => start.toISOString())
  const buckets = await collect(
    resolved,
    window,
    scope,
    { kind: 'bucket', column: dateField, interval },
    (value) => {
      const at = toDate(value)
      return at === undefined ? undefined : startOfBucket(at, interval).toISOString()
    },
  )
  const values = new Map<string, number | null>()
  for (const key of keys)
    values.set(key, resultOf(widget.fn, buckets.get(key) ?? newAccumulator(resolved.field)))
  return {
    ...base,
    kind: 'trend',
    window: info(window),
    interval,
    points: keys.map((start) => ({ start, value: values.get(start) ?? null })),
  }
}

async function computeTable(
  resolved: ResolvedWidget,
  period: Period | undefined,
  scope: EngineScope,
  base: Base,
): Promise<TableData> {
  const widget = resolved.widget
  const groupBy = resolved.groupBy
  if (groupBy === undefined) throw new TypeError(`widget "${widget.name}" has no groupBy.`)
  const window = period === undefined ? undefined : statWindow(scope.now, period)
  const groups = await collect(
    resolved,
    window,
    scope,
    { kind: 'column', column: groupBy },
    groupKey,
  )
  const ranked: TableRow[] = [...groups.entries()]
    .map(([key, acc]) => ({ key, value: resultOf(widget.fn, acc) }))
    .sort(compareRows)
  const rows = ranked.slice(0, widget.limit)
  return {
    ...base,
    kind: 'table',
    window: info(window),
    groupBy: groupBy.name,
    rows,
    truncated: ranked.length > widget.limit,
    ...(hasOpenKeys(groupBy, rows) ? { openKeys: true as const } : {}),
  }
}

/** A record id as the marker expects one: a whole number or a UUID. */
const ID_KEY =
  /^(\d{1,30}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

/** A number as a numeric group key should read: an optional minus, digits, optional decimals. */
const NUMBER_KEY = /^-?\d+(\.\d+)?$/

/**
 * Are a table's keys stored values a client must treat as untrusted text (`openKeys`)? Always for
 * a string `groupBy`. For a foreign id, when any shown key is not a whole number or a UUID; for a
 * numeric column, when any shown key is not a plain number. The ORM reads both as numbers today,
 * but SQLite keeps whatever text was written into an INTEGER or DECIMAL column, so the marker must
 * not depend on the column's declared kind. Enum and boolean groups never are (declared values).
 * Mirrors `@strutvane/charts`' `hasOpenKeys`.
 *
 * @example
 * hasOpenKeys(nameColumn, rows) // true
 * hasOpenKeys(authorIdColumn, [{ key: '1', value: 3 }]) // false
 * hasOpenKeys(quantityColumn, [{ key: '<b>2</b>', value: 1 }]) // true
 */
export function hasOpenKeys(groupBy: WidgetColumn, rows: readonly TableRow[]): boolean {
  if (groupBy.role === 'label') return true
  const pattern =
    groupBy.role === 'relation' ? ID_KEY : groupBy.role === 'numeric' ? NUMBER_KEY : undefined
  if (pattern === undefined) return false
  return rows.some((row) => row.key !== null && !pattern.test(row.key))
}

/** Largest value first; `null` values last; ties by key (so results are stable). */
function compareRows(a: TableRow, b: TableRow): number {
  if (a.value !== b.value) {
    if (a.value === null) return 1
    if (b.value === null) return -1
    return b.value - a.value
  }
  if (a.key === b.key) return 0
  if (a.key === null) return 1
  if (b.key === null) return -1
  return a.key < b.key ? -1 : 1
}

/** One aggregate over one window (or all time). */
async function aggregateOver(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
): Promise<number | null> {
  if (resolved.widget.fn === 'count' && scope.view === undefined)
    return scopedQuery(resolved, window, scope).count()
  const cells = await collect(resolved, window, scope, undefined, () => TOTAL)
  return resultOf(resolved.widget.fn, cells.get(TOTAL) ?? newAccumulator(resolved.field))
}

/** The one key of an ungrouped computation. */
const TOTAL = '__total__'

/** What a computation groups by: nothing, a column, or a time bucket of a date column. */
export type Grouping =
  | { readonly kind: 'column'; readonly column: WidgetColumn }
  | { readonly kind: 'bucket'; readonly column: WidgetColumn; readonly interval: BucketInterval }

/**
 * The accumulator of every group, keyed by `keyOf(stored value)` (`undefined`: left out, e.g. a
 * row without a date). From one `aggregate()` statement, or from the rows where SQL can't give the
 * same answer (see the module comment); `not_aggregatable` is raised before any statement is sent.
 */
async function collect<TKey>(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
  grouping: Grouping | undefined,
  keyOf: (value: unknown) => TKey | undefined,
): Promise<Map<TKey, Accumulator>> {
  if (scope.view !== undefined || groupsByCollation(resolved, grouping))
    return collectFromRows(resolved, window, scope, grouping, keyOf)
  try {
    return await collectFromSql(resolved, window, scope, grouping, keyOf)
  } catch (error) {
    if (error instanceof AggregateTooManyGroupsError)
      throw new DashboardsProblem('payload_too_large', [], { cause: error })
    if (!(error instanceof OrmUsageError && error.code === 'not_aggregatable')) throw error
    return collectFromRows(resolved, window, scope, grouping, keyOf)
  }
}

/**
 * Would SQL grouping follow the column's collation rather than the stored value? Only for a
 * string (`label`) group on MySQL or MariaDB, case- and accent-insensitive by default. Enum,
 * boolean, id, number and date groups compare equal values only, on every engine.
 *
 * @example
 * groupsByCollation(resolveWidget(byAuthor), { kind: 'column', column: name }) // true on MySQL
 */
export function groupsByCollation(
  resolved: ResolvedWidget,
  grouping: Grouping | undefined,
): boolean {
  if (grouping?.kind !== 'column' || grouping.column.role !== 'label') return false
  return isMysqlFamily(asModel(resolved.widget.model).connection().grammar.dialect)
}

/** Result aliases of the statement (lower snake case, as `aggregate()` requires). */
const GROUP = 'grp'
const ROWS = 'row_count'
const VALUES = 'value_count'
const VALUE = 'value'

async function collectFromSql<TKey>(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
  grouping: Grouping | undefined,
  keyOf: (value: unknown) => TKey | undefined,
): Promise<Map<TKey, Accumulator>> {
  const fn = resolved.widget.fn
  const field = resolved.field
  const values: Record<string, unknown> = { [ROWS]: count() }
  if (field !== undefined && fn !== 'count') {
    values[VALUES] = count(field.name)
    // avg is the exact sum divided here, exactly as resultOf divides a row sum.
    values[VALUE] =
      fn === 'min' ? min(field.name) : fn === 'max' ? max(field.name) : sum(field.name)
  }
  const spec: RuntimeAggregateSpec =
    grouping === undefined
      ? { values }
      : {
          by: {
            [GROUP]:
              grouping.kind === 'column'
                ? grouping.column.name
                : bucket(grouping.column.name, bucketUnit(grouping), { timeZone: 'UTC' }),
          },
          values,
        }
  const rows = await aggregateRows(
    scopedQuery(resolved, window, scope),
    spec,
    scope.maxGroups ?? DEFAULT_MAX_GROUPS,
  )
  const scale = field?.scale ?? 0
  const float = field?.kind === 'double'
  const groups = new Map<TKey, Accumulator>()
  for (const row of rows) {
    const rowCount = countOf(row[ROWS])
    // An ungrouped statement answers one row on an empty set; groups never have 0 rows.
    if (rowCount === 0) continue
    const key = keyOf(grouping === undefined ? undefined : row[GROUP])
    if (key === undefined) continue
    const partial = Accumulator.fromPartial(scale, float, {
      rows: rowCount,
      count: countOf(row[VALUES]),
      ...(fn === 'sum' || fn === 'avg' ? { sum: row[VALUE] } : {}),
      ...(fn === 'min' ? { min: row[VALUE] } : {}),
      ...(fn === 'max' ? { max: row[VALUE] } : {}),
    })
    const existing = groups.get(key)
    if (existing === undefined) groups.set(key, partial)
    else existing.merge(partial)
  }
  return groups
}

/**
 * The bucket unit for a trend. A DATE column has no hours: its hour bucket is its midnight, which
 * is also its day bucket, so it is grouped by day (the key is the same instant).
 */
function bucketUnit(grouping: Extract<Grouping, { kind: 'bucket' }>): BucketUnit {
  return grouping.interval === 'hour' && grouping.column.kind === 'date' ? 'day' : grouping.interval
}

/** The row path: every matching row (at most `maxRows`), added to its group. */
async function collectFromRows<TKey>(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
  grouping: Grouping | undefined,
  keyOf: (value: unknown) => TKey | undefined,
): Promise<Map<TKey, Accumulator>> {
  const field = resolved.field
  const groups = new Map<TKey, Accumulator>()
  for (const row of await boundedRows(resolved, window, scope)) {
    const key = keyOf(grouping === undefined ? undefined : read(row, grouping.column.name))
    if (key === undefined) continue
    let acc = groups.get(key)
    if (acc === undefined) {
      acc = newAccumulator(field)
      groups.set(key, acc)
    }
    acc.add(field === undefined ? null : read(row, field.name))
  }
  return groups
}

/** A count the framework returned (a safe whole number); anything else is refused. */
function countOf(value: unknown): number {
  if (value === undefined || value === null) return 0
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  throw new TypeError('The database returned a widget count in an unexpected format.')
}

/**
 * The spec `aggregate()` takes, with names chosen at run time. Every name comes from the widget
 * definition, checked against the schema at boot (`columns.ts`: hidden, secret, id and tenant
 * columns are never usable) and against the policy's readable fields (`policy.ts`); the framework
 * checks every name again against its snapshot before any SQL exists.
 */
interface RuntimeAggregateSpec {
  readonly by?: Readonly<Record<string, unknown>>
  readonly values: Readonly<Record<string, unknown>>
}

/** `aggregate()` as a builder offers it to names checked at run time. */
interface RuntimeAggregate {
  aggregate(
    spec: RuntimeAggregateSpec,
    options: { readonly maxGroups: number },
  ): Promise<readonly Readonly<Record<string, unknown>>[]>
}

/**
 * Run `aggregate()` with run-time names. The builder's static types only accept column names
 * known at compile time (from the app's generated table types), which a library can't have, and
 * the framework has no run-time-name entry yet (RFC-0014 §1 `Model.column()`, not shipped): the
 * call is widened here, in this one place, and the framework re-checks every name, unit and alias
 * at run time (RFC-0014 §3).
 */
function aggregateRows(
  query: Query,
  spec: RuntimeAggregateSpec,
  maxGroups: number,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const runtime = query as unknown as RuntimeAggregate
  return runtime.aggregate(spec, { maxGroups })
}

/**
 * The matching rows, refused (never truncated) above `maxRows`, and, when the policy's `view`
 * reads the record, only the rows it allows.
 */
async function boundedRows(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
): Promise<readonly object[]> {
  const rows = await scopedQuery(resolved, window, scope)
    .limit(scope.maxRows + 1)
    .get()
  if (rows.length > scope.maxRows) throw new DashboardsProblem('payload_too_large')
  const view = scope.view
  if (view === undefined) return rows
  const visible: object[] = []
  for (const row of rows) {
    scope.signal?.throwIfAborted()
    if (await view(row)) visible.push(row)
  }
  return visible
}

/** The builder query with every scope applied: tenant (by the ORM), policy, window. */
function scopedQuery(
  resolved: ResolvedWidget,
  window: TimeWindow | undefined,
  scope: EngineScope,
): Query {
  // A request whose time ran out starts no further query (the limiter already answered 503).
  scope.signal?.throwIfAborted()
  const query = asModel(resolved.widget.model).query()
  if (scope.signal !== undefined) query.withSignal(scope.signal)
  query.wherePolicy(scope.filter, { actor: scope.actor })
  const dateField = resolved.dateField
  if (window !== undefined && dateField !== undefined) {
    query.filter(dateField.name, 'gte', bound(dateField, window.from))
    query.filter(dateField.name, 'lt', bound(dateField, window.to))
  }
  return query
}

/**
 * A window bound in the form the column stores. DATE columns hold whole days, so a bound with a
 * time of day rounds up to the next day: a rolling "30 days" on a DATE column is the 30 whole days
 * ending today, on every engine.
 */
function bound(column: WidgetColumn, at: Date): unknown {
  if (column.kind !== 'date') return at
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  const day = midnight === at.getTime() ? at : new Date(midnight + 86_400_000)
  return day.toISOString().slice(0, 10)
}

function newAccumulator(field: WidgetColumn | undefined): Accumulator {
  return new Accumulator(field?.scale ?? 0, field?.kind === 'double')
}

/** One own attribute of a model row, nothing inherited, nothing serialised. */
function read(row: object, name: string): unknown {
  return Object.hasOwn(row, name) ? Reflect.get(row, name) : null
}

/**
 * The group of a row's value, as text. For a string column this is stored, untrusted text (it can
 * be `__proto__` or `constructor`): groups are therefore keyed in a `Map` and returned as
 * `{ key, value }` rows, never used as object property names, and rows are read with
 * `Object.hasOwn` ({@link read}), so no stored value can reach a prototype.
 */
function groupKey(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value
  if (typeof value !== 'string') return undefined
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function info(window: TimeWindow | undefined): WindowInfo | null {
  return window === undefined
    ? null
    : { from: window.from.toISOString(), to: window.to.toISOString() }
}
