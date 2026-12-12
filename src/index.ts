/**
 * `@strutvane/dashboards`: the browser-safe part, the wire format of the dashboards endpoints, the
 * message catalog and the UTC period math. Server code is in `@strutvane/dashboards/server`.
 *
 * @module
 */
export {
  type AggregateFn,
  type BucketInterval,
  type DashboardList,
  type DashboardSummary,
  type DashboardView,
  DEFAULT_BASE_PATH,
  type PeriodSpec,
  type StatData,
  type TableData,
  type TableRow,
  type TrendChart,
  type TrendData,
  type TrendPoint,
  type ValueFormat,
  WIRE_VERSION,
  type WidgetData,
  type WidgetDisplay,
  type WidgetKind,
  type WidgetSummary,
  type WindowInfo,
} from './shared/contract.ts'
export { DASHBOARDS_MESSAGES_EN, formatMessage, type MessageCatalog } from './shared/messages.ts'
export {
  bucketStarts,
  MAX_BUCKETS,
  type Period,
  parsePeriod,
  previousWindow,
  startOfBucket,
  statWindow,
  type TimeWindow,
  trendWindow,
} from './shared/period.ts'
