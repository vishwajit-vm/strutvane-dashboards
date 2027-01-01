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
 * 3. **each widget's model**, by BOTH authorities, and denied when either denies:
 *    - the model's **class policy** (`./policy.ts`), as the framework's CRUD API authorizes it:
 *      `viewAny`, the list scope ANDed into the query, the readable fields bounding every column
 *      the widget reads, and a record-reading `view` asked per row;
 *    - the **PermissionProvider**: `can(<resource>.viewAny)` or a `viewAny` row filter that is not
 *      FALSE, that row filter ANDed in too, and, when it reports readable fields
 *      (`filterableFields`) for the resource, every column among them. The set is read strictly,
 *      as `@strutvane/charts` and the CRUD API read it: an empty set means "nothing readable", so
 *      a widget reading any column is hidden (`@strutvane/auth` 0.5 answers every readable field,
 *      also for resources without an auth policy, and an empty set only when none is readable).
 *      Anything but a set is a provider bug and read as empty (fail closed). A provider without
 *      `filterableFields` has no field rules; the class policy's readable fields apply either way.
 *    A widget the actor may not see answers 404, the same as one that doesn't exist.
 *
 * These endpoints are answered from the `http.onRequest` hook, before route middleware, so the
 * app's `throttle:api` doesn't apply: every request (list, layout, data) counts against this
 * package's own per-actor rate limit, and permission decisions are memoised within one request.
 *
 * Results are cached (when a cache store is given) inside the tenant scope, under a key that hashes
 * the tenant, the whole actor (id, type, roles and attributes, so a filter that refers to an actor
 * attribute is keyed by its value) and the exact row filter, so one actor's numbers are never
 * served to another. Every response is `Cache-Control: private, no-store` for HTTP caches.
 *
 * Failure scenarios: an unknown parameter or period → 422 listing every issue; too many rows →
 * 422 asking for a shorter period; rate limit or too many requests in flight → 429; overload, a
 * slow request (access checks and cache included) or a client that went away → 503; a tenancy
 * error or a policy that can't compile → 403/500 (fail closed) with a log line; a PermissionProvider
 * that throws → 500, logged, never "allowed".
 *
 * **One bad widget never breaks the others.** The provider leaves invalid widgets out at boot;
 * the handler can still meet one lazily (built without the provider, or before the schema was
 * registered):
 * - a widget that fails its check against its model is switched off: absent from the layout and
 *   404 for its data, exactly like a widget that doesn't exist (a 500 would tell a real name from
 *   a typo). The reason is logged once per schema: `dashboards.widget_invalid` when its columns
 *   don't fit (a {@link DashboardsDefinitionError}, with where it was defined),
 *   `dashboards.widget_failed` for anything else (its table is missing, the schema isn't
 *   registered). It is checked again when the schema is registered again, so a fix heals it
 *   without a restart;
 * - a failure while authorizing one widget (a policy that can't compile, a policy store that is
 *   down) leaves that widget out of the layout, logged (`dashboards.widget_failed`, at most once a
 *   minute per widget and error), and its data answers 500 (fail closed; only someone who may
 *   open the dashboard gets that far). The layout and every other widget still answer. Only a
 *   failure of the dashboard's own permission check (the PermissionProvider itself) fails the
 *   whole layout.
 *
 * Signed out, every request answers 401 before any dashboard or widget is looked up, so an
 * existing, a switched-off and an unknown widget can't be told apart.
 *
 * A request that carries a tenant never reads a table every tenant shares (`users` without a
 * tenant column): such a widget is switched off for that request (404, left out of the layout),
 * whatever `tenancy` the handler was given. Repeated failures are logged at most once a minute
 * per dashboard, widget and error (and actor, for a refused tenancy), the next line counting the
 * ones left out; a `TenantScopeMissingError` is logged every time.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type {
  Actor,
  Logger,
  Permission,
  PermissionProvider,
  QueryFilter,
} from '@strutvane/framework/contracts'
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
import { viewAnyPermission } from '../shared/permissions.ts'
import { asModel, sharedTableProblem } from './columns.ts'
import {
  type Dashboard,
  DashboardsDefinitionError,
  type ResolvedWidget,
  resolveWidget,
  type Widget,
  widgetSchemaToken,
  widgetSource,
} from './define.ts'
import { computeWidget, DEFAULT_MAX_GROUPS, DEFAULT_MAX_ROWS, MAX_GROUPS_LIMIT } from './engine.ts'
import {
  createLimiter,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_RATE_LIMIT,
  DEFAULT_TIMEOUT_MS,
} from './limiter.ts'
import { type DashboardsPolicies, type PolicyAccess, policyAccess } from './policy.ts'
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
  /**
   * The app's class policies (the framework's `PolicyRegistry`). Without it every widget is
   * hidden (fail closed): the CRUD API authorizes through these, so dashboards must too.
   */
  readonly policies?: DashboardsPolicies
  /** URL prefix. Default {@link DEFAULT_BASE_PATH}. */
  readonly basePath?: string
  readonly logger?: Logger
  readonly cache?: DashboardsCache
  /** Seconds to cache a widget result. Default {@link DEFAULT_CACHE_TTL}. */
  readonly cacheTtl?: number
  /**
   * The most groups one table widget may have; more is a 422, never a truncated table. Default
   * {@link DEFAULT_MAX_GROUPS}.
   */
  readonly maxGroups?: number
  /**
   * The most rows one widget may read where rows are still read (a record-reading `view`, a string
   * table on MySQL/MariaDB, a decimal SQLite can't sum exactly; see `engine.ts`). Default
   * {@link DEFAULT_MAX_ROWS}.
   */
  readonly maxRows?: number
  /** Requests (every endpoint) per actor per minute, or `false`. Default {@link DEFAULT_RATE_LIMIT}. */
  readonly rateLimit?: number | false
  readonly maxConcurrent?: number
  readonly timeoutMs?: number
  /** The clock (tests pass a fixed one). */
  readonly now?: () => Date
  /** Messages over the English catalog (translations). */
  readonly messages?: MessageCatalog
  /**
   * Does the app run with tenancy on? Decides whether widgets on `users` (shared by every tenant
   * in the skeleton) may answer: only when tenancy is off, or `users` has a tenant column. Omitted
   * means unknown, and such widgets are switched off (fail closed). The provider passes it.
   */
  readonly tenancy?: boolean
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
  const policies = options.policies
  const dashboards = distinctDashboards(options.dashboards, options.logger)
  const byName = new Map(dashboards.map((d) => [d.name, d]))
  const cacheTtl = options.cacheTtl ?? DEFAULT_CACHE_TTL
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS
  const maxGroups = options.maxGroups ?? DEFAULT_MAX_GROUPS
  // The framework's own bounds for maxGroups: refused at boot, not on the first request.
  if (!Number.isSafeInteger(maxGroups) || maxGroups < 1 || maxGroups > MAX_GROUPS_LIMIT)
    throw new TypeError(
      `createDashboardsHandler: maxGroups must be a whole number from 1 to 1000000; got ${String(maxGroups)}.`,
    )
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

  /**
   * The decisions of one request, memoised: a layout asks the same `can` / `filterFor` /
   * `filterableFields` / policy questions for many widgets, and must not hit the permission store
   * (or the policy files) once per widget.
   */
  const decisions = (actor: Actor): Decisions => {
    const memo = new Map<string, Promise<unknown>>()
    const once = <T>(key: string, ask: () => Promise<T>): Promise<T> => {
      const known = memo.get(key)
      if (known !== undefined) return known as Promise<T>
      const asked = ask()
      memo.set(key, asked)
      return asked
    }
    return {
      can: (permission) =>
        once(`can|${permission}`, async () => {
          const decision: unknown = await permissions.can(actor, permission)
          // Only a literal `allowed: true` admits: a provider answering `'yes'`, `1` or an object
          // (a JavaScript provider, a bug) is a refusal, never a grant by truthiness.
          return (
            typeof decision === 'object' &&
            decision !== null &&
            Reflect.get(decision, 'allowed') === true
          )
        }),
      filterFor: (permission, resource) =>
        once(`filter|${permission}|${resource}`, () =>
          permissions.filterFor(actor, permission, resource),
        ),
      fields: (resource) =>
        once(`fields|${resource}`, async () => {
          if (permissions.filterableFields === undefined) return undefined
          const fields: unknown = await permissions.filterableFields(actor, resource)
          // Anything but a set is a provider bug: nothing readable (fail closed).
          return fields instanceof Set ? (fields as ReadonlySet<string>) : new Set<string>()
        }),
      policy: (resolved) =>
        policies === undefined
          ? Promise.resolve(undefined)
          : once(`policy|${modelKey(resolved.widget.model)}`, () =>
              policyAccess(policies, resolved.widget.model, actor),
            ),
    }
  }

  /** The dashboard, or 404 when it doesn't exist or the actor may not open it (same answer). */
  const openable = async (ask: Decisions, name: string): Promise<Dashboard> => {
    const dashboard = DASHBOARD_SEGMENT.test(name) ? byName.get(name) : undefined
    if (dashboard === undefined || !(await ask.can(dashboard.permission)))
      throw new DashboardsProblem('not_found')
    return dashboard
  }

  /**
   * What the actor may see of a widget's model, or `undefined` when either authority refuses:
   * the class policy (as the CRUD API) AND the PermissionProvider.
   */
  const access = async (
    ask: Decisions,
    resolved: ResolvedWidget,
  ): Promise<WidgetAccess | undefined> => {
    const policy = await ask.policy(resolved)
    if (policy === undefined) return undefined
    const readable = policy.readable
    if (readable !== undefined && resolved.columns.some((name) => !readable.has(name)))
      return undefined
    const resource = resolved.widget.resource
    const permission = viewAnyPermission(resource)
    const [allowed, filter] = await Promise.all([
      ask.can(permission),
      ask.filterFor(permission, resource),
    ])
    if (!allowed && filter.op === 'false') return undefined
    if (resolved.columns.length > 0) {
      const fields = await ask.fields(resource)
      // Strict: an empty set means nothing is readable, so any column read hides the widget (an
      // empty set must never widen access). The class policy's fields were checked above.
      if (fields !== undefined && resolved.columns.some((name) => !fields.has(name)))
        return undefined
    }
    return { filter: andFilters(policy.filter, filter), view: policy.view }
  }

  const widgetSummary = (d: Dashboard, w: Widget): WidgetSummary => ({
    name: w.name,
    kind: w.kind,
    display: w.display,
    label: w.label,
    description: w.description,
    span: w.span,
    fn: w.fn,
    periods: w.periods,
    interval: w.interval ?? null,
    format: w.format,
    href: `${basePath}/${d.name}/widgets/${w.name}`,
  })

  const list = async (ask: Decisions): Promise<DashboardList> => {
    const visible: DashboardSummary[] = []
    for (const dashboard of dashboards)
      if (await ask.can(dashboard.permission)) visible.push(summary(dashboard))
    visible.sort((a, b) => a.order - b.order || (a.label < b.label ? -1 : 1))
    return { version: WIRE_VERSION, dashboards: visible }
  }

  /**
   * When each (widget, error) left out of a layout was last logged: an outage (a policy store
   * down) would otherwise log every affected widget on every layout request. Logged again at most
   * once a minute per widget and error name.
   */
  const layoutFailures = new WeakMap<Widget, LogThrottle>()
  const layoutFailure = (dashboard: Dashboard, widget: Widget, error: unknown): void => {
    const { error: name } = failure(error)
    const seen = layoutFailures.get(widget) ?? createLogThrottle()
    layoutFailures.set(widget, seen)
    const suppressed = seen(name)
    if (suppressed === undefined) return
    options.logger?.error('dashboards.widget_failed', {
      dashboard: dashboard.name,
      widget: widget.name,
      error: name,
      ...(suppressed > 0 ? { suppressed } : {}),
    })
  }

  /** Repeated failures answered by {@link toProblem} are logged at most once a minute each. */
  const quiet = createLogThrottle()

  /**
   * Map any error to a problem; unexpected ones are logged and answered 500 (fail closed).
   *
   * Logging: a refused tenancy (`TenantRequiredError`: a tenant table without a tenant) is a
   * client or configuration mistake that repeats on every request, so it is logged once a minute
   * per dashboard, widget, actor and error, and the next line says how many were left out
   * (`suppressed`). A `TenantScopeMissingError` is a scoping bug: it is logged every time. Other
   * failures are logged once a minute per dashboard, widget and error name.
   */
  const toProblem = (error: unknown, where: Where): DashboardsProblem => {
    if (error instanceof DashboardsProblem) return error
    const fields = {
      dashboard: where.dashboard ?? null,
      widget: where.widget ?? null,
      error: errorName(error),
    }
    if (error instanceof TenantScopeMissingError) {
      options.logger?.warn('dashboards.tenancy_refused', { ...fields, actor: where.actor ?? null })
      return new DashboardsProblem('forbidden')
    }
    if (error instanceof TenantRequiredError) {
      const key = `tenancy_refused|${fields.error}|${fields.dashboard}|${fields.widget}|${where.actor}`
      const suppressed = quiet(key)
      if (suppressed !== undefined)
        options.logger?.warn('dashboards.tenancy_refused', {
          ...fields,
          actor: where.actor ?? null,
          ...(suppressed > 0 ? { suppressed } : {}),
        })
      return new DashboardsProblem('forbidden')
    }
    const suppressed = quiet(`widget_failed|${fields.error}|${fields.dashboard}|${fields.widget}`)
    if (suppressed !== undefined)
      options.logger?.error('dashboards.widget_failed', {
        ...fields,
        ...(suppressed > 0 ? { suppressed } : {}),
      })
    return new DashboardsProblem('internal_error')
  }

  /**
   * Widgets reported as reading a table every tenant shares (`users`) in a request that carries
   * a tenant: logged once each.
   */
  const sharedReported = new WeakSet<Widget>()

  /**
   * The request-time guard on shared tables, independent of how tenancy was detected: a request
   * that carries a tenant runs with tenancy on, so a widget on a table every tenant shares
   * (`users` without a tenant column) would count other tenants' records. It is switched off for
   * that request like an invalid widget (404, left out of the layout), whatever `tenancy` the
   * handler was given.
   */
  const guardShared = (
    dashboard: Dashboard,
    resolved: ResolvedWidget,
    context: DashboardsRequestContext,
  ): void => {
    if (context.tenantId === undefined) return
    const problem = sharedTableProblem(asModel(resolved.widget.model), true)
    if (problem === undefined) return
    const widget = resolved.widget
    if (!sharedReported.has(widget)) {
      sharedReported.add(widget)
      options.logger?.error('dashboards.widget_invalid', {
        dashboard: dashboard.name,
        widget: widget.name,
        definedAt: widgetSource(widget) ?? null,
        error: `widget "${widget.name}": ${problem}`,
        effect: 'This widget is switched off in tenant requests (left out of the layout, 404).',
      })
    }
    throw new DashboardsProblem('not_found')
  }

  /**
   * The widgets that failed their check, each with the schema it failed on. Until the schema
   * changes, a request answers from here without re-checking or logging again: the check reads
   * only the model and the registered schema, so it fails the same way until the schema changes,
   * and a broken widget costs no more per request than one that doesn't exist.
   */
  const failures = new WeakMap<Widget, { readonly schema: object }>()

  /**
   * The widget checked against its model. A widget that fails its check, for any reason, is
   * switched off: left out of the layout and answered exactly like a widget that doesn't exist
   * (404; a 500 would tell a real widget name from a typo). The reason is logged once per schema:
   * `dashboards.widget_invalid` for a definition mistake (with where it was defined),
   * `dashboards.widget_failed` otherwise (its table is missing, say). Re-checked when the schema
   * is registered again (watch mode after a migration), so a fixed widget heals without a restart.
   * Signed-out requests never get here (401 first), so they learn nothing about widgets.
   */
  const resolve = (dashboard: Dashboard, widget: Widget): ResolvedWidget => {
    const schema = widgetSchemaToken(widget)
    if (failures.get(widget)?.schema === schema) throw new DashboardsProblem('not_found')
    try {
      const resolved = resolveWidget(widget, { tenancy: options.tenancy })
      failures.delete(widget)
      return resolved
    } catch (error) {
      failures.set(widget, { schema })
      if (error instanceof DashboardsDefinitionError)
        options.logger?.error('dashboards.widget_invalid', {
          dashboard: dashboard.name,
          widget: widget.name,
          definedAt: widgetSource(widget) ?? null,
          error: error.message,
          effect: 'This widget is switched off (left out of the layout, 404) until it is fixed.',
        })
      else
        options.logger?.error('dashboards.widget_failed', {
          dashboard: dashboard.name,
          widget: widget.name,
          definedAt: widgetSource(widget) ?? null,
          // The check reads the model and the schema only, never rows, so its message holds
          // table and column names, not stored values.
          error: describe(error),
          effect:
            'This widget is switched off (left out of the layout, 404) until the schema changes.',
        })
      throw new DashboardsProblem('not_found')
    }
  }

  const layout = async (
    ask: Decisions,
    name: string,
    context: DashboardsRequestContext,
    where: Where,
  ): Promise<DashboardView> => {
    const dashboard = await openable(ask, name)
    where.dashboard = dashboard.name
    const widgets: WidgetSummary[] = []
    for (const widget of dashboard.widgets) {
      let visible: boolean
      try {
        const resolved = resolve(dashboard, widget)
        guardShared(dashboard, resolved, context)
        // A widget on a tenant table answers 403 in a request without a tenant, every time: it
        // is left out of the layout instead of drawing a card that can only fail.
        visible =
          !(context.tenantId === undefined && isTenantTable(resolved)) &&
          (await access(ask, resolved)) !== undefined
      } catch (error) {
        // One widget that can't be checked must not take the layout down: leave it out (fail
        // closed for that widget). A switched-off widget was logged by `resolve`.
        if (!(error instanceof DashboardsProblem)) layoutFailure(dashboard, widget, error)
        continue
      }
      if (visible) widgets.push(widgetSummary(dashboard, widget))
    }
    return { version: WIRE_VERSION, dashboard: summary(dashboard), widgets }
  }

  const data = async (
    ask: Decisions,
    request: DataRequest,
    signal: AbortSignal,
  ): Promise<WidgetData> => {
    const { actor, context } = request
    const dashboard = await openable(ask, request.dashboard)
    request.where.dashboard = dashboard.name
    const widget = WIDGET_SEGMENT.test(request.widget)
      ? dashboard.widgets.find((w) => w.name === request.widget)
      : undefined
    if (widget === undefined) throw new DashboardsProblem('not_found')
    request.where.widget = widget.name
    const resolved = resolve(dashboard, widget)
    guardShared(dashboard, resolved, context)
    // Access before anything about the widget is read: a hidden widget answers exactly like a
    // missing one (404), whatever the query says.
    const scope = await access(ask, resolved)
    if (scope === undefined) throw new DashboardsProblem('not_found')
    const period = readPeriod(widget, request.query, catalog)
    const key = cacheKey(context, actor, scope.filter, dashboard.name, resolved, period)
    const cache = cacheTtl > 0 ? options.cache : undefined
    // The cache is read and written inside the tenant scope, like the computation.
    const pipeline = async (): Promise<WidgetData> => {
      if (cache !== undefined) {
        const hit = await readCache(cache, key, options.logger)
        if (hit !== undefined) return hit
      }
      const result = await limiter.compute({
        actorKey: actorKeyOf(actor),
        key,
        signal,
        work: (computeSignal) =>
          computeWidget(dashboard.name, resolved, period, {
            actor,
            filter: scope.filter,
            view: scope.view,
            maxRows,
            maxGroups,
            now: now(),
            signal: computeSignal,
          }),
      })
      if (cache !== undefined) await writeCache(cache, key, result, cacheTtl, options.logger)
      return result
    }
    return context.tenantId === undefined ? pipeline() : runWithTenant(context.tenantId, pipeline)
  }

  const route = async (
    request: Request,
    context: DashboardsRequestContext,
    where: Where,
  ): Promise<unknown> => {
    if (request.method !== 'GET') throw new DashboardsProblem('method_not_allowed')
    const actor = context.actor
    if (actor === null) throw new DashboardsProblem('unauthenticated')
    where.actor = actorKeyOf(actor)
    // Every endpoint counts: route middleware (`throttle:api`) never runs for these.
    limiter.hit(actorKeyOf(actor))
    const url = new URL(request.url)
    const rest = url.pathname.slice(basePath.length).replace(/\/$/, '')
    const segments = rest === '' ? [] : rest.slice(1).split('/')
    const [first, second, third, ...extra] = segments
    return limiter.within(request.signal, async (signal) => {
      const ask = decisions(actor)
      if (first === undefined) {
        rejectParameters(url.searchParams, [], catalog)
        return list(ask)
      }
      if (second === undefined) {
        rejectParameters(url.searchParams, [], catalog)
        return layout(ask, first, context, where)
      }
      if (second === 'widgets' && third !== undefined && extra.length === 0)
        return data(
          ask,
          { actor, context, dashboard: first, widget: third, query: url.searchParams, where },
          signal,
        )
      throw new DashboardsProblem('not_found')
    })
  }

  return {
    basePath,
    matches(request) {
      const path = new URL(request.url).pathname
      return path === basePath || path.startsWith(`${basePath}/`)
    },
    async fetch(request, context) {
      // Filled in as the request is understood (only names that exist), for the log lines.
      const where: Where = {}
      try {
        const body = await route(request, context, where)
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      } catch (error) {
        return problemResponse(toProblem(error, where), catalog)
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
 * The cache key: a hash of everything the result depends on, so two requests share an entry only
 * if they'd compute the same numbers anyway (and never across tenants):
 * - the tenant;
 * - the whole actor: id, type, tenant, roles and attributes. A row filter may refer to the actor
 *   (`{ $actor: 'attrs.region' }`) and a policy's per-row `view` may read any of it, so the key
 *   holds the values those references bind to, not just the actor's id;
 * - the exact row filter (class-policy scope AND provider filter), dashboard, widget and period;
 * - the widget's definition and its table's schema ({@link widgetFingerprint}), so a redeploy that
 *   changes a widget under the same name, or a migration, never serves the old result.
 */
function cacheKey(
  context: DashboardsRequestContext,
  actor: Actor,
  filter: QueryFilter,
  dashboard: string,
  resolved: ResolvedWidget,
  period: PeriodSpec | undefined,
): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        context.tenantId ?? null,
        actor.type,
        actor.id,
        Reflect.get(actor, 'tenantId') ?? null,
        [...actor.roles].sort(),
        actor.attrs,
        filter,
        dashboard,
        resolved.widget.name,
        widgetFingerprint(resolved),
        period ?? null,
      ]),
    )
    .digest('hex')
  return `dashboards:v${WIRE_VERSION}:g${CACHE_GENERATION}:${hash}`
}

/**
 * Bumped whenever a result computed by an older release must not be served: 2 = 0.2.1, whose
 * tables carry `openKeys` (a 0.2.0 entry in a shared store would lack the marker until it
 * expired).
 */
const CACHE_GENERATION = 2

/** Do the widget's rows belong to one tenant (`t.tenant()`)? */
function isTenantTable(resolved: ResolvedWidget): boolean {
  return asModel(resolved.widget.model).metadata().tenant !== undefined
}

/** Fingerprints by resolved widget (a resolved widget is one per definition and schema). */
const FINGERPRINTS = new WeakMap<ResolvedWidget, string>()

/**
 * A digest of everything a widget's numbers depend on besides the request: its table, the
 * definition (kind, function, columns, interval, limit, comparison, periods) and the schema facts
 * of its table (every column's definition, soft deletes). The schema is hashed by content, not by
 * the identity of `Model.info()`, so processes sharing one cache store agree on the key; it is
 * computed once per resolved widget, which is new for every registered schema.
 *
 * @example
 * widgetFingerprint(resolveWidget(revenue)) // 'a3f…' (64 hex characters)
 */
function widgetFingerprint(resolved: ResolvedWidget): string {
  const known = FINGERPRINTS.get(resolved)
  if (known !== undefined) return known
  const w = resolved.widget
  const info = asModel(w.model).info()
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        [
          info.name,
          info.softDeletes,
          [...info.columns.values()],
          w.resource,
          w.kind,
          w.fn,
          w.field ?? null,
          w.dateField ?? null,
          w.groupBy ?? null,
          w.interval ?? null,
          w.limit,
          w.compare,
          w.periods,
        ],
        // A column default may be a bigint; anything else JSON can't hold (a function) drops out.
        (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value),
      ),
    )
    .digest('hex')
  FINGERPRINTS.set(resolved, digest)
  return digest
}

/** The rate-limit and in-flight key of an actor. */
function actorKeyOf(actor: Actor): string {
  return `${actor.type}:${actor.id}`
}

/** One memo key per model class (two classes may share a name; their identity differs). */
const MODEL_KEYS = new WeakMap<object, string>()
let modelKeySeq = 0
function modelKey(model: object): string {
  let key = MODEL_KEYS.get(model)
  if (key === undefined) {
    modelKeySeq += 1
    key = String(modelKeySeq)
    MODEL_KEYS.set(model, key)
  }
  return key
}

/** Both filters must hold (constant TRUE members dropped, FALSE wins). */
function andFilters(a: QueryFilter, b: QueryFilter): QueryFilter {
  if (a.op === 'false' || b.op === 'false') return { op: 'false' }
  if (a.op === 'true') return b
  if (b.op === 'true') return a
  return { op: 'and', filters: [a, b] }
}

/** What one widget may read: the combined row filter and the per-row `view`, if any. */
interface WidgetAccess {
  readonly filter: QueryFilter
  readonly view: ((row: object) => Promise<boolean>) | undefined
}

/** The memoised decisions of one request. */
interface Decisions {
  can(permission: Permission): Promise<boolean>
  filterFor(permission: Permission, resource: string): Promise<QueryFilter>
  fields(resource: string): Promise<ReadonlySet<string> | undefined>
  policy(resolved: ResolvedWidget): Promise<PolicyAccess | undefined>
}

/** What a log line may say about the request: names that exist, and the actor key. */
interface Where {
  dashboard?: string
  widget?: string
  actor?: string
}

/** A widget data request, as the router parsed it. */
interface DataRequest {
  readonly where: Where
  readonly actor: Actor
  readonly context: DashboardsRequestContext
  readonly dashboard: string
  readonly widget: string
  readonly query: URLSearchParams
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

/**
 * Asked before logging a line under `key`: `undefined` to stay quiet, or the number of lines left
 * out under that key since the last one logged (0 the first time), for its `suppressed` field.
 */
export type LogThrottle = (key: string) => number | undefined

/** Keys one throttle remembers; the oldest is forgotten first (an actor key per client). */
const MAX_THROTTLE_KEYS = 1000

/**
 * A throttle for repeated log lines: an outage (a policy store down, a client without a tenant)
 * would otherwise log the same line on every request. At most one line a minute per key, and the
 * next line counts the ones left out. The clock is monotonic (`performance.now()`), so a wall
 * clock set back can't silence a key; a negative difference logs at once all the same. Keys come
 * from the code path and names that exist (and actor keys), at most {@link MAX_THROTTLE_KEYS}.
 *
 * @example
 * const quiet = createLogThrottle()
 * const suppressed = quiet('widget_failed|TypeError|sales|revenue')
 * if (suppressed !== undefined) logger.error('dashboards.widget_failed', { suppressed })
 */
export function createLogThrottle(clock: () => number = () => performance.now()): LogThrottle {
  const last = new Map<string, { at: number; suppressed: number }>()
  return (key) => {
    const at = clock()
    const seen = last.get(key)
    if (seen !== undefined) {
      const elapsed = at - seen.at
      if (elapsed >= 0 && elapsed < LOG_AGAIN_AFTER_MS) {
        seen.suppressed += 1
        return undefined
      }
      last.delete(key)
    }
    if (last.size >= MAX_THROTTLE_KEYS) {
      const oldest = last.keys().next()
      if (oldest.done !== true) last.delete(oldest.value)
    }
    last.set(key, { at, suppressed: 0 })
    return seen?.suppressed ?? 0
  }
}

/** How long a widget left out of the layout for the same error stays quiet in the log. */
const LOG_AGAIN_AFTER_MS = 60_000

/**
 * The dashboards with a name of their own. Dashboards sharing a name are all left out (which one
 * was meant can't be known, and a list would show one while the URL opens the other) and logged.
 * The provider already drops them at boot; this guards a handler built without it.
 */
function distinctDashboards(
  dashboards: readonly Dashboard[],
  logger: Logger | undefined,
): Dashboard[] {
  const named = new Map<string, number>()
  for (const d of dashboards) named.set(d.name, (named.get(d.name) ?? 0) + 1)
  for (const [name, times] of named)
    if (times > 1)
      logger?.error('dashboards.dashboard_invalid', {
        dashboard: name,
        error: `${times} dashboards are named "${name}". Names must be unique: rename all but one.`,
      })
  return dashboards.filter((d) => named.get(d.name) === 1)
}

/** What is logged about an unexpected failure: its name only (a driver error may quote values). */
function failure(error: unknown): { readonly error: string } {
  return { error: errorName(error) }
}

/** A failed widget check for the log: its error's name and message (schema facts only). */
function describe(error: unknown): { readonly name: string; readonly message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}
