/**
 * The wire format of the dashboards endpoints: what `@strutvane/ui` (or any client) reads. Plain
 * JSON, browser-safe, versioned by {@link WIRE_VERSION} so a client can refuse a shape it doesn't
 * know instead of drawing nonsense.
 *
 * Endpoints (under the configured base path, default {@link DEFAULT_BASE_PATH}):
 * - `GET {base}`: the dashboards this actor may open ({@link DashboardList});
 * - `GET {base}/{dashboard}`: one dashboard's layout, with only the widgets this actor may see
 *   ({@link DashboardView});
 * - `GET {base}/{dashboard}/widgets/{widget}?period=30d`: one widget's data ({@link WidgetData}).
 *
 * Widgets are fetched one by one on purpose: each is cached and rate-limited on its own, one slow
 * or forbidden widget never blanks the whole page, and the UI can refresh one card.
 *
 * @module
 */

/** The version of this wire format. Bumped on any breaking change. */
export const WIRE_VERSION: 1 = 1

/** Where the endpoints live unless `config/dashboards.ts` says otherwise. */
export const DEFAULT_BASE_PATH: string = '/api/_dashboards'

/** The widget kinds of 0.1. */
export type WidgetKind = 'stat' | 'trend' | 'table'

/**
 * How a client draws a widget (RFC-0016 §3.6, the `widget-grid` screen of `@strutvane/ui`):
 * `stat` → `stat`, `trend` → `line` (default) or `bar` (the trend's `chart` option),
 * `table` → `table`.
 *
 * @example
 * const display: WidgetDisplay = 'bar'
 */
export type WidgetDisplay = 'stat' | 'line' | 'bar' | 'table'

/** How a `trend` is drawn: as a line (default) or as bars. */
export type TrendChart = 'line' | 'bar'

/** The aggregate functions a widget may compute. */
export type AggregateFn = 'count' | 'sum' | 'avg' | 'min' | 'max'

/** The time buckets a trend may use (UTC; weeks start on Monday, ISO 8601). */
export type BucketInterval = 'hour' | 'day' | 'week' | 'month'

/**
 * A rolling period: a whole number and a unit (`h` hours, `d` days, `w` weeks, `m` months, `y`
 * years), e.g. `30d`, `12w`, `6m`.
 *
 * @example
 * const period: PeriodSpec = '30d'
 */
export type PeriodSpec = `${number}${'h' | 'd' | 'w' | 'm' | 'y'}`

/** One entry of {@link DashboardList}. */
export interface DashboardSummary {
  readonly name: string
  readonly label: string
  readonly description: string | null
  readonly icon: string
  readonly order: number
}

/** `GET {base}`. */
export interface DashboardList {
  readonly version: typeof WIRE_VERSION
  readonly dashboards: readonly DashboardSummary[]
}

/** A widget as the layout lists it (no data). */
export interface WidgetSummary {
  readonly name: string
  readonly kind: WidgetKind
  /**
   * How to draw it (added in 0.2, additive: the wire `version` stays 1). A client that finds no
   * `display` derives it from `kind` (`trend` → `line`).
   */
  readonly display: WidgetDisplay
  readonly label: string
  readonly description: string | null
  /** Grid columns the widget spans (1–12). */
  readonly span: number
  readonly fn: AggregateFn
  /** The periods the client may ask for; the first is the default. */
  readonly periods: readonly PeriodSpec[]
  /** `trend` only: the bucket size. */
  readonly interval: BucketInterval | null
  /** How values should be formatted (a hint, never applied on the server). */
  readonly format: ValueFormat
  /** The data URL, relative to the server root. */
  readonly href: string
}

/**
 * A formatting hint for the client (never applied on the server):
 * - `number`: the value in the viewer's locale;
 * - `currency`: an amount in the app's currency, drawn with 2 decimals and **no symbol** (the
 *   contract carries no currency code; put it in the widget's label, e.g. "Revenue (EUR)");
 * - `percent`: a **ratio**, `0.25` → 25 % (so a stored percentage such as `25` must be divided by
 *   100 first, or use `number`).
 *
 * This is how `@strutvane/ui`'s `widget-grid` screen draws them.
 */
export type ValueFormat = 'number' | 'currency' | 'percent'

/** `GET {base}/{dashboard}`. */
export interface DashboardView {
  readonly version: typeof WIRE_VERSION
  readonly dashboard: DashboardSummary
  readonly widgets: readonly WidgetSummary[]
}

/** The time window a result covers (ISO 8601, UTC, `to` exclusive). */
export interface WindowInfo {
  readonly from: string
  readonly to: string
}

/** Facts every widget result carries. */
interface ResultBase {
  readonly version: typeof WIRE_VERSION
  readonly dashboard: string
  readonly widget: string
  readonly fn: AggregateFn
  readonly period: PeriodSpec | null
  readonly window: WindowInfo | null
  /** When the value was computed (a cached result keeps its original time). */
  readonly computedAt: string
}

/** A `stat` widget's data: one value, optionally compared with the period before. */
export interface StatData extends ResultBase {
  readonly kind: 'stat'
  readonly value: number | null
  /** The same aggregate over the previous window of equal length, when `compare` is on. */
  readonly previous: number | null
  readonly previousWindow: WindowInfo | null
  /**
   * `(value - previous) / |previous|`, or `null` when there is no comparison or `previous` is 0
   * or empty (a change from nothing has no meaningful ratio).
   */
  readonly change: number | null
}

/** One bucket of a trend. */
export interface TrendPoint {
  /** Bucket start, ISO 8601 UTC. */
  readonly start: string
  readonly value: number | null
}

/** A `trend` widget's data: every bucket of the window, empty ones included. */
export interface TrendData extends ResultBase {
  readonly kind: 'trend'
  readonly interval: BucketInterval
  readonly points: readonly TrendPoint[]
}

/** One row of a top-N table. */
export interface TableRow {
  /** The group value as text (`null` for rows with no value). */
  readonly key: string | null
  readonly value: number | null
}

/** A `table` widget's data: the top N groups by value. */
export interface TableData extends ResultBase {
  readonly kind: 'table'
  readonly groupBy: string
  readonly rows: readonly TableRow[]
  /** More groups existed than the limit. */
  readonly truncated: boolean
  /**
   * `true` when the row keys are values stored in the rows: a string `groupBy` (anything a user
   * could type, `__proto__` and `<script>` included), related ids that are not whole numbers or
   * UUIDs, or numeric groups with a key that is not a plain number (SQLite keeps text written into
   * a numeric column). Such keys are **untrusted text**: render them as text, never as HTML, and look them
   * up with a `Map` or `Object.hasOwn`, never as bare object properties. Absent otherwise
   * (declared enum/boolean values, plain numbers, numeric or UUID ids). Optional, so 0.2.0 results still
   * match the type. The same marker as `@strutvane/charts`' `meta.openKeys`.
   */
  readonly openKeys?: true
}

/** `GET {base}/{dashboard}/widgets/{widget}`. */
export type WidgetData = StatData | TrendData | TableData
