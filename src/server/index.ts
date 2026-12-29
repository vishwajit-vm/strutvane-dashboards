/**
 * `@strutvane/dashboards/server`: the definition API, the aggregate engine and the HTTP handler.
 * Server-only: definitions hold model classes and the engine runs queries.
 *
 * @module
 */
export { type DashboardModel, type WidgetColumn, widgetColumns } from './columns.ts'
export {
  type Aggregate,
  avg,
  type ColumnsOf,
  checkDashboards,
  count,
  type Dashboard,
  type DashboardDefinition,
  DashboardsDefinitionError,
  dashboardPermissions,
  defineDashboard,
  max,
  min,
  type ResolvedWidget,
  type ResolveOptions,
  resolveWidget,
  type StatDefinition,
  stat,
  sum,
  type TableDefinition,
  type TrendDefinition,
  table,
  trend,
  type Widget,
} from './define.ts'
export {
  computeWidget,
  DEFAULT_MAX_GROUPS,
  DEFAULT_MAX_ROWS,
  type EngineScope,
  PER_BUCKET_COUNT_LIMIT,
} from './engine.ts'
export {
  createDashboardsHandler,
  type DashboardsCache,
  type DashboardsHandler,
  type DashboardsHandlerOptions,
  type DashboardsRequestContext,
  DEFAULT_CACHE_TTL,
} from './handler.ts'
export { DEFAULT_MAX_CONCURRENT, DEFAULT_RATE_LIMIT, DEFAULT_TIMEOUT_MS } from './limiter.ts'
export {
  DASHBOARDS_PROBLEM_CODES,
  DashboardsProblem,
  type DashboardsProblemCode,
} from './problems.ts'
