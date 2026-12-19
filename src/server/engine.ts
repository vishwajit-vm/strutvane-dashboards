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
 * - when the policy's `view` reads the record, that per-row check too, on every row read (as the
 *   CRUD API's `index` does). A count can't ask it in SQL, so such a model's counts read rows as
 *   well (bounded by `maxRows`): correctness over reach;
 * - the period bounds, bound as values through `filter()` (checked against the schema).
 *
 * Strategy, because the 0.4 builder has `count()` but no `SUM`/`GROUP BY`:
 * - a **count** with no grouping (and no per-row `view`) is one `COUNT(*)` per window;
 * - a **count trend** of at most {@link PER_BUCKET_COUNT_LIMIT} buckets is one `COUNT(*)` per
 *   bucket (each bounded by the date index, still any table size);
 * - everything else reads the matching rows, bounded by `maxRows` (a larger result is refused with
 *   a 422 asking for a shorter period, never truncated silently), and aggregates them here, exactly
 *   (`numbers.ts`) and in UTC buckets (`shared/period.ts`), so every engine agrees by construction.
 * When the framework gains aggregate push-down (RFC "Framework gaps"), only this file changes.
 *
 * @module
 */
import type { Actor, QueryFilter } from '@strutvane/framework/contracts'
import type { ModelBase } from '@strutvane/framework/database'
import type {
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

/** The most rows one widget reads by default (config `maxRows` changes it). */
export const DEFAULT_MAX_ROWS = 20_000

/** Count trends up to this many buckets run one `COUNT(*)` per bucket instead of reading rows. */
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
  readonly maxRows: number
  readonly now: Date
  /** Aborts when the request's time runs out: no further query is started. */
  readonly signal?: AbortSignal
}

type Query = ReturnType<typeof ModelBase.query>

/**
 * Compute one widget for one period (`undefined` for widgets without periods). Throws
 * {@link DashboardsProblem} `payload_too_large` above `maxRows`; any other error (tenancy, a broken
 * policy) propagates for the handler to map.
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
  const values = new Map<string, number | null>()
  if (
    widget.fn === 'count' &&
    scope.view === undefined &&
    starts.length <= PER_BUCKET_COUNT_LIMIT
  ) {
    for (let i = 0; i < starts.length; i += 1) {
      const from = starts[i] as Date
      const to = starts[i + 1] ?? window.to
      values.set(keys[i] as string, await scopedQuery(resolved, { from, to }, scope).count())
    }
  } else {
    const buckets = new Map<string, Accumulator>()
    for (const row of await boundedRows(resolved, window, scope)) {
      const at = toDate(read(row, dateField.name))
      if (at === undefined) continue
      const key = startOfBucket(at, interval).toISOString()
      let acc = buckets.get(key)
      if (acc === undefined) {
        acc = newAccumulator(resolved.field)
        buckets.set(key, acc)
      }
      acc.add(resolved.field === undefined ? null : read(row, resolved.field.name))
    }
    for (const key of keys)
      values.set(key, resultOf(widget.fn, buckets.get(key) ?? newAccumulator(resolved.field)))
  }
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
  const groups = new Map<string | null, Accumulator>()
  for (const row of await boundedRows(resolved, window, scope)) {
    const key = groupKey(read(row, groupBy.name))
    let acc = groups.get(key)
    if (acc === undefined) {
      acc = newAccumulator(resolved.field)
      groups.set(key, acc)
    }
    acc.add(resolved.field === undefined ? null : read(row, resolved.field.name))
  }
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
  const acc = newAccumulator(resolved.field)
  const field = resolved.field
  for (const row of await boundedRows(resolved, window, scope))
    acc.add(field === undefined ? null : read(row, field.name))
  return resultOf(resolved.widget.fn, acc)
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
