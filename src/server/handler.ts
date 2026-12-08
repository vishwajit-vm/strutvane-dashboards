/**
 * The HTTP side: three read-only JSON endpoints under the base path (default `/api/_dashboards`),
 * answered from the `http.onRequest` hook with the actor and tenant the identity layer resolved.
 *
 * | Request | Answer |
 * |---|---|
 * | `GET {base}` | the dashboards the actor may open |
 * | `GET {base}/{dashboard}` | its layout, with only the widgets the actor may see |
 * | `GET {base}/{dashboard}/widgets/{widget}?period=30d` | one widget's data |
 *
 * Access, deny by default at every step:
 * 1. **no actor → 401**, always (there are no public dashboards);
 * 2. **the dashboard's permission** (`can(actor, dashboard.permission)`): without it the dashboard
 *    doesn't exist for this actor (absent from the list, 404 on its URLs: no enumeration);
 * 3. **each widget's model**: like the framework's list route, allowed when `can(<resource>.viewAny)`
 *    allows it or the `viewAny` row filter is not FALSE; that row filter is then applied, so an
 *    aggregate never counts a row the actor couldn't list. When the PermissionProvider reports
 *    readable fields (`filterableFields`), every column the widget reads must be among them, or
 *    the widget is forbidden: a sum over an unreadable column would leak it.
 *
 * Results are cached (when a cache store is given) under a key that hashes the tenant, the actor
 * and the exact row filter, so one actor's numbers are never served to another. Every response is
 * `Cache-Control: private, no-store` for HTTP caches.
 *
 * Failure scenarios: an unknown parameter or period → 422 listing every issue; too many rows →
 * 422 asking for a shorter period; rate limit → 429; overload or a slow query → 503; a tenancy
 * error or a policy that can't compile → 403/500 (fail closed) with a log line; a PermissionProvider
 * that throws → 500, logged, never "allowed".
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { Actor, Logger, PermissionProvider, QueryFilter } from '@strutvane/framework/contracts'
import {
  runWithTenant,
  TenantRequiredError,
  TenantScopeMissingError,
} from '@strutvane/framework/database'
import {
  type DashboardList,
  type DashboardSummary,
  type DashboardView,
  DEFAULT_BASE_PATH,
  type PeriodSpec,
  WIRE_VERSION,
  type WidgetData,
  type WidgetSummary,
} from '../shared/contract.ts'
import { DASHBOARDS_MESSAGES_EN, type MessageCatalog } from '../shared/messages.ts'
import {
  type Dashboard,
  DashboardsDefinitionError,
  type ResolvedWidget,
  resolveWidget,
  type Widget,
} from './define.ts'
import { computeWidget, DEFAULT_MAX_ROWS } from './engine.ts'
import {
  createLimiter,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_RATE_LIMIT,
  DEFAULT_TIMEOUT_MS,
} from './limiter.ts'
import { DashboardsProblem, issue, problemResponse } from './problems.ts'

/** Seconds a widget result is cached by default (0 turns caching off). */
export const DEFAULT_CACHE_TTL = 60

/** The slice of a framework cache store the handler uses. */
export interface DashboardsCache {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown, ttlSeconds?: number): Promise<void>
}

/** Who is asking: what the identity layer resolved for this request. */
export interface DashboardsRequestContext {
  readonly actor: Actor | null
  readonly tenantId?: string
}

/** What {@link createDashboardsHandler} takes. */
export interface DashboardsHandlerOptions {
  readonly dashboards: readonly Dashboard[]
  /** Decides every permission (`@strutvane/auth`, or any implementation). */
  readonly permissions: PermissionProvider
  /** URL prefix. Default {@link DEFAULT_BASE_PATH}. */
  readonly basePath?: string
  readonly logger?: Logger
  readonly cache?: DashboardsCache
  /** Seconds to cache a widget result. Default {@link DEFAULT_CACHE_TTL}. */
  readonly cacheTtl?: number
  /** The most rows one widget may read. Default {@link DEFAULT_MAX_ROWS}. */
  readonly maxRows?: number
  /** Widget requests per actor per minute, or `false`. Default {@link DEFAULT_RATE_LIMIT}. */
  readonly rateLimit?: number | false
  readonly maxConcurrent?: number
  readonly timeoutMs?: number
  /** The clock (tests pass a fixed one). */
  readonly now?: () => Date
  /** Messages over the English catalog (translations). */
  readonly messages?: MessageCatalog
}

/** The handler the provider plugs into `http.onRequest`. */
export interface DashboardsHandler {
  readonly basePath: string
  /** Is this request for the dashboards endpoints? */
  matches(request: Request): boolean
  /** Answer a request (call only when {@link DashboardsHandler.matches} is true). */
  fetch(request: Request, context: DashboardsRequestContext): Promise<Response>
}

const DASHBOARD_SEGMENT = /^[a-z][a-z0-9_-]{0,63}$/
const WIDGET_SEGMENT = /^[a-z][a-z0-9_]{0,63}$/
const MAX_ISSUES = 10

/**
 * Create the dashboards handler.
 *
 * @example
 * const handler = createDashboardsHandler({ dashboards: [sales], permissions })
 * const response = await handler.fetch(request, { actor, tenantId })
 */
export function createDashboardsHandler(options: DashboardsHandlerOptions): DashboardsHandler {
  const basePath = options.basePath ?? DEFAULT_BASE_PATH
  const catalog = { ...DASHBOARDS_MESSAGES_EN, ...options.messages }
  const permissions = options.permissions
  const byName = new Map(options.dashboards.map((d) => [d.name, d]))
  const cacheTtl = options.cacheTtl ?? DEFAULT_CACHE_TTL
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS
  const now = options.now ?? (() => new Date())
  const limiter = createLimiter({
    rateLimit: options.rateLimit ?? DEFAULT_RATE_LIMIT,
    maxConcurrent: options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  })

  const summary = (d: Dashboard): DashboardSummary => ({
    name: d.name,
    label: d.label,
    description: d.description,
    icon: d.icon,
    order: d.order,
  })

  const mayOpen = async (actor: Actor, dashboard: Dashboard): Promise<boolean> =>
    (await permissions.can(actor, dashboard.permission)).allowed

  /** The dashboard, or 404 when it doesn't exist or the actor may not open it (same answer). */
  const openable = async (actor: Actor, name: string): Promise<Dashboard> => {
    const dashboard = DASHBOARD_SEGMENT.test(name) ? byName.get(name) : undefined
    if (dashboard === undefined || !(await mayOpen(actor, dashboard)))
      throw new DashboardsProblem('not_found')
    return dashboard
  }

  /** The row filter for a widget, or `undefined` when the actor may not see it. */
  const access = async (
    actor: Actor,
    resolved: ResolvedWidget,
  ): Promise<QueryFilter | undefined> => {
    const resource = resolved.widget.resource
    const permission = `${resource}.viewAny` as const
    const [decision, filter] = await Promise.all([
      permissions.can(actor, permission),
      permissions.filterFor(actor, permission, resource),
    ])
    if (!decision.allowed && filter.op === 'false') return undefined
    if (permissions.filterableFields !== undefined && resolved.columns.length > 0) {
      const readable = await permissions.filterableFields(actor, resource)
      if (resolved.columns.some((name) => !readable.has(name))) return undefined
    }
    return filter
  }

  const widgetSummary = (d: Dashboard, w: Widget): WidgetSummary => ({
    name: w.name,
    kind: w.kind,
    label: w.label,
    description: w.description,
    span: w.span,
    fn: w.fn,
    periods: w.periods,
    interval: w.interval ?? null,
    format: w.format,
    href: `${basePath}/${d.name}/widgets/${w.name}`,
  })

  const list = async (actor: Actor): Promise<DashboardList> => {
    const visible: DashboardSummary[] = []
    for (const dashboard of options.dashboards)
      if (await mayOpen(actor, dashboard)) visible.push(summary(dashboard))
    visible.sort((a, b) => a.order - b.order || (a.label < b.label ? -1 : 1))
    return { version: WIRE_VERSION, dashboards: visible }
  }

  const layout = async (actor: Actor, name: string): Promise<DashboardView> => {
    const dashboard = await openable(actor, name)
    const widgets: WidgetSummary[] = []
    for (const widget of dashboard.widgets)
      if ((await access(actor, resolveWidget(widget))) !== undefined)
        widgets.push(widgetSummary(dashboard, widget))
    return { version: WIRE_VERSION, dashboard: summary(dashboard), widgets }
  }

  const data = async (
    actor: Actor,
    context: DashboardsRequestContext,
    dashboardName: string,
    widgetName: string,
    query: URLSearchParams,
  ): Promise<WidgetData> => {
    const dashboard = await openable(actor, dashboardName)
    const widget = WIDGET_SEGMENT.test(widgetName)
      ? dashboard.widgets.find((w) => w.name === widgetName)
      : undefined
    if (widget === undefined) throw new DashboardsProblem('not_found')
    const period = readPeriod(widget, query, catalog)
    const resolved = resolveWidget(widget)
    const filter = await access(actor, resolved)
    if (filter === undefined) throw new DashboardsProblem('forbidden')
    limiter.hit(`${actor.type}:${actor.id}`)
    const key = cacheKey(context, actor, filter, dashboard.name, widget.name, period)
    if (options.cache !== undefined && cacheTtl > 0) {
      const hit = await readCache(options.cache, key, options.logger)
      if (hit !== undefined) return hit
    }
    const compute = (): Promise<WidgetData> =>
      computeWidget(dashboard.name, resolved, period, { actor, filter, maxRows, now: now() })
    const result = await limiter.run(() =>
      context.tenantId === undefined ? compute() : runWithTenant(context.tenantId, compute),
    )
    if (options.cache !== undefined && cacheTtl > 0)
      await writeCache(options.cache, key, result, cacheTtl, options.logger)
    return result
  }

  const route = async (request: Request, context: DashboardsRequestContext): Promise<unknown> => {
    if (request.method !== 'GET') throw new DashboardsProblem('method_not_allowed')
    const actor = context.actor
    if (actor === null) throw new DashboardsProblem('unauthenticated')
    const url = new URL(request.url)
    const rest = url.pathname.slice(basePath.length).replace(/\/$/, '')
    const segments = rest === '' ? [] : rest.slice(1).split('/')
    const [first, second, third, ...extra] = segments
    if (first === undefined) {
      rejectParameters(url.searchParams, [], catalog)
      return list(actor)
    }
    if (second === undefined) {
      rejectParameters(url.searchParams, [], catalog)
      return layout(actor, first)
    }
    if (second === 'widgets' && third !== undefined && extra.length === 0)
      return data(actor, context, first, third, url.searchParams)
    throw new DashboardsProblem('not_found')
  }

  return {
    basePath,
    matches(request) {
      const path = new URL(request.url).pathname
      return path === basePath || path.startsWith(`${basePath}/`)
    },
    async fetch(request, context) {
      try {
        const body = await route(request, context)
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      } catch (error) {
        return problemResponse(toProblem(error, options.logger), catalog)
      }
    },
  }
}

/** The single allowed `period` (default: the widget's first), or a 422 listing every issue. */
function readPeriod(
  widget: Widget,
  query: URLSearchParams,
  catalog: MessageCatalog,
): PeriodSpec | undefined {
  rejectParameters(query, widget.periods.length > 0 ? ['period'] : [], catalog)
  const values = query.getAll('period')
  if (values.length === 0) return widget.periods[0]
  const value = values[0]
  const match = widget.periods.find((p) => p === value)
  if (match === undefined)
    throw new DashboardsProblem('validation_failed', [
      issue(
        'period',
        'dashboards.issue.period_not_allowed',
        { allowed: widget.periods.join(', ') },
        catalog,
      ),
    ])
  return match
}

/** 422 for any parameter not in `allowed`, or given twice. */
function rejectParameters(
  query: URLSearchParams,
  allowed: readonly string[],
  catalog: MessageCatalog,
): void {
  const issues = []
  const seen = new Set<string>()
  for (const name of query.keys()) {
    if (issues.length >= MAX_ISSUES) break
    // The name is echoed back in the message: cap it so a huge parameter isn't reflected whole.
    const shown = name.length > 40 ? `${name.slice(0, 40)}…` : name
    if (!allowed.includes(name))
      issues.push(issue(shown, 'dashboards.issue.unknown_parameter', { parameter: shown }, catalog))
    else if (seen.has(name))
      issues.push(
        issue(shown, 'dashboards.issue.repeated_parameter', { parameter: shown }, catalog),
      )
    seen.add(name)
  }
  if (issues.length > 0) throw new DashboardsProblem('validation_failed', issues)
}

/**
 * The cache key: a hash of everything the result depends on, the tenant, the actor and the exact
 * row filter included, so two actors share an entry only if they'd compute the same numbers anyway
 * (and never across tenants).
 */
function cacheKey(
  context: DashboardsRequestContext,
  actor: Actor,
  filter: QueryFilter,
  dashboard: string,
  widget: string,
  period: PeriodSpec | undefined,
): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        context.tenantId ?? null,
        actor.type,
        actor.id,
        filter,
        dashboard,
        widget,
        period ?? null,
      ]),
    )
    .digest('hex')
  return `dashboards:v${WIRE_VERSION}:${hash}`
}

async function readCache(
  cache: DashboardsCache,
  key: string,
  logger: Logger | undefined,
): Promise<WidgetData | undefined> {
  try {
    const value = await cache.get(key)
    if (typeof value === 'string') {
      const parsed: unknown = JSON.parse(value)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        Reflect.get(parsed, 'version') === WIRE_VERSION
      )
        return parsed as WidgetData
    }
  } catch (error) {
    // A broken cache must never break the dashboard: compute instead.
    logger?.warn('dashboards.cache_read_failed', { error: errorName(error) })
  }
  return undefined
}

async function writeCache(
  cache: DashboardsCache,
  key: string,
  value: WidgetData,
  ttl: number,
  logger: Logger | undefined,
): Promise<void> {
  try {
    await cache.put(key, JSON.stringify(value), ttl)
  } catch (error) {
    logger?.warn('dashboards.cache_write_failed', { error: errorName(error) })
  }
}

/** Map any error to a problem; unexpected ones are logged and answered 500 (fail closed). */
function toProblem(error: unknown, logger: Logger | undefined): DashboardsProblem {
  if (error instanceof DashboardsProblem) return error
  if (error instanceof TenantRequiredError || error instanceof TenantScopeMissingError) {
    logger?.warn('dashboards.tenancy_refused', { error: errorName(error) })
    return new DashboardsProblem('forbidden')
  }
  logger?.error('dashboards.widget_failed', {
    error: errorName(error),
    // Only definition errors carry a message worth logging; a driver error may quote row values.
    ...(error instanceof DashboardsDefinitionError ? { message: error.message } : {}),
  })
  return new DashboardsProblem('internal_error')
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}
