/**
 * `@strutvane/dashboards/provider`: the provider an app lists in `bootstrap/providers.ts` (the
 * installer adds it). It serves the dashboards endpoints and registers an admin screen per
 * dashboard, which `@strutvane/ui` draws (RFC-0016).
 *
 * It connects to the app only through the framework's public seams (integration map §2), never
 * through another add-on:
 * - **container token `DashboardsToken`** (mechanism 2): the app's dashboards, when it binds them
 *   instead of passing them to {@link createDashboardsProvider};
 * - **container token `PermissionProviderToken`** (2): every access decision. Without one, every
 *   request is answered 403: dashboards are never open by default, not even locally;
 * - **container token `PolicyRegistryToken`** (2): the app's class policies, which every widget
 *   must also pass, as the CRUD API's routes do. Without a registry every widget is hidden;
 * - the endpoints are answered from the hook, **before route middleware**, so the app's
 *   `throttle:api` does not apply to them; the handler rate-limits every endpoint itself;
 * - **hook `http.onRequest`** (3, handler `dashboards.serve`, after `auth.identity`): requests under
 *   the base path are answered here with the resolved actor and tenant; others pass untouched;
 * - **container token `ScreenRegistryToken`** (2, framework 0.5): one `widget-grid` screen per
 *   dashboard (`src/screens.ts`), registered in `boot()` only while the package is enabled. The
 *   framework serves each one, per actor, in the manifest (mechanism 6), deny by default;
 * - **HTTP + manifest** (6): the JSON endpoints; and, only on a framework without a screen
 *   registry, the 0.1 `app.navigation` entries for the sidebar (the fallback);
 * - **`LoggerToken`** and **`CacheManagerToken`** (2) when present.
 *
 * Settings come from `config/dashboards.ts` (key `dashboards`). Dashboards are code (they hold
 * model classes), so they never come from config, which may be cached as JSON.
 *
 * Failure scenarios:
 * - **no `config/dashboards.ts`:** the defaults;
 * - **an invalid or unknown setting:** the boot fails naming it (a typo must never loosen limits);
 * - **a widget naming an unusable column:** the boot fails with the usable columns
 *   (`DashboardsDefinitionError`) when the schema is registered; otherwise its first request
 *   answers 500 and logs why;
 * - **two dashboards with one name, a screen path another page has (`screen_path_conflict`: move
 *   `uiPath`), or a dashboard name too long for a screen id:** the boot fails, saying how to fix it;
 * - **an icon that isn't an icon name:** the screen has no icon, and boot warns once.
 *
 * @module
 */
import { CacheManagerToken, denyAllPermissions, PolicyRegistryToken } from '@strutvane/framework'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type Logger,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  type Application,
  defineMessages,
  defineProvider,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
  type Token,
  token,
} from '@strutvane/framework/core'
import { registerDashboardScreens } from './screens.ts'
import {
  checkDashboards,
  type Dashboard,
  DashboardsDefinitionError,
  resolveWidget,
} from './server/define.ts'
import { DEFAULT_MAX_ROWS } from './server/engine.ts'
import {
  createDashboardsHandler,
  type DashboardsCache,
  DEFAULT_CACHE_TTL,
} from './server/handler.ts'
import { DEFAULT_MAX_CONCURRENT, DEFAULT_RATE_LIMIT, DEFAULT_TIMEOUT_MS } from './server/limiter.ts'
import type { DashboardsPolicies } from './server/policy.ts'
import { DEFAULT_BASE_PATH } from './shared/contract.ts'
import { DASHBOARDS_MESSAGES_EN } from './shared/messages.ts'

/**
 * The app's dashboards: bind them in a service provider when not passing them to the factory.
 *
 * @example
 * app.container.value(DashboardsToken, [sales, support])
 */
export const DashboardsToken: Token<readonly Dashboard[]> = token<readonly Dashboard[]>(
  'strutvane.dashboards.dashboards',
)

/**
 * `config/dashboards.ts`: the data-only settings.
 *
 * @example
 * export default defineConfig((env) => ({ cacheTtl: env.integer('DASHBOARDS_CACHE_TTL', 60) }))
 */
export interface DashboardsConfig {
  /** Serve the endpoints at all. Default `true`. */
  readonly enabled?: boolean
  /**
   * URL prefix of the JSON endpoints. Default `/api/_dashboards`. Its last segment must start with
   * `_` and it must not be (or contain) a reserved prefix such as `/api` or `/auth`.
   */
  readonly path?: string
  /**
   * Where `@strutvane/ui` shows a dashboard: its screen is at `<uiPath>/<name>`. Default
   * `/dashboards`. Move it when the app has a page there (the boot stops with
   * `screen_path_conflict`).
   */
  readonly uiPath?: string
  /** Show each dashboard screen in the sidebar. Default `true` (`false`: reachable by link only). */
  readonly navigation?: boolean
  /** Sidebar group heading (at most 40 characters are shown). Default `Dashboards`. */
  readonly navigationGroup?: string
  /** Seconds to cache a widget result (per tenant, actor and row filter). Default 60; 0 = off. */
  readonly cacheTtl?: number
  /** Which framework cache store to use. Default: the app's default store. */
  readonly cacheStore?: string
  /** The most rows one widget may read. Default 20,000. */
  readonly maxRows?: number
  /** Widget requests per actor per minute, or `false`. Default 120. */
  readonly rateLimit?: number | false
  /** Widget computations at once in this process. Default 4. */
  readonly maxConcurrent?: number
  /** Milliseconds before a widget answers 503. Default 10,000. */
  readonly timeoutMs?: number
}

/** Options for {@link createDashboardsProvider}. */
export interface DashboardsProviderOptions {
  /** The dashboards, instead of (and overriding) the ones bound with {@link DashboardsToken}. */
  readonly dashboards?: readonly Dashboard[]
}

/** The config key the installer registers `config/dashboards.ts` under. */
export const CONFIG_KEY = 'dashboards'

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const HOOK_NAME = 'dashboards.serve'

/** The slice of the framework's navigation registry the provider uses (root `Application`). */
interface NavigationLike {
  add(item: {
    readonly name: string
    readonly label: string
    readonly path: string
    readonly icon: string
    readonly group: string
    readonly order: number
    readonly permission: string | null
  }): void
}

/**
 * Create the dashboards provider (a factory, so every app and test gets fresh state).
 *
 * @example
 * // app/providers/dashboards.provider.ts
 * import { createDashboardsProvider } from '@strutvane/dashboards/provider'
 * import { dashboards } from '../dashboards/index.ts'
 * export default createDashboardsProvider({ dashboards })
 */
export function createDashboardsProvider(options: DashboardsProviderOptions = {}): Provider {
  return defineProvider({
    name: '@strutvane/dashboards',
    register() {
      // Nothing to bind: the dashboards token is the app's to bind.
    },
    boot(app) {
      const cfg = readConfig(app)
      if (cfg.enabled === false) return
      const logger = app.container.has(LoggerToken)
        ? app.make(LoggerToken).child({ component: 'dashboards' })
        : undefined
      const dashboards =
        options.dashboards ?? (app.container.has(DashboardsToken) ? app.make(DashboardsToken) : [])
      checkDashboards(dashboards)
      checkWidgets(dashboards, logger)
      const handler = createDashboardsHandler({
        dashboards,
        permissions: permissionsFor(app, logger),
        ...policiesFor(app, logger),
        basePath: cfg.path ?? DEFAULT_BASE_PATH,
        ...(logger === undefined ? {} : { logger }),
        ...cacheFor(app, cfg),
        maxRows: cfg.maxRows ?? DEFAULT_MAX_ROWS,
        rateLimit: cfg.rateLimit ?? DEFAULT_RATE_LIMIT,
        maxConcurrent: cfg.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
        timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      })
      addCatalog(app)
      // RFC-0016 §4.2: a screen per dashboard; navigation entries only on an older framework.
      if (!registerDashboardScreens(app, dashboards, cfg, logger) && cfg.navigation !== false)
        addNavigation(app, dashboards, cfg)
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          if (!handler.matches(p.request)) return undefined
          control.stop()
          const answered: HttpRequestHookPayload = {
            ...p,
            response: await handler.fetch(p.request, {
              actor: p.actor,
              ...(p.tenant === undefined ? {} : { tenantId: p.tenant.id }),
            }),
          }
          return answered
        },
        { name: HOOK_NAME, after: ['auth.identity'] },
      )
    },
  })
}

/**
 * Resolve every widget now so a misconfigured one fails the boot. A widget whose model schema
 * isn't registered yet (some test setups) is checked on its first request instead.
 */
function checkWidgets(dashboards: readonly Dashboard[], logger: Logger | undefined): void {
  for (const dashboard of dashboards)
    for (const widget of dashboard.widgets) {
      try {
        resolveWidget(widget)
      } catch (error) {
        if (error instanceof DashboardsDefinitionError) throw error
        logger?.debug('dashboards.widget_check_deferred', {
          dashboard: dashboard.name,
          widget: widget.name,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }
}

/** The app's PermissionProvider, or deny-all with a warning (fail closed, every environment). */
function permissionsFor(
  app: Pick<Application, 'container' | 'make'>,
  logger: Logger | undefined,
): PermissionProvider {
  if (app.container.has(PermissionProviderToken)) return app.make(PermissionProviderToken)
  logger?.warn('dashboards.no_permission_provider', {
    detail:
      'No PermissionProvider is bound, so every dashboard answers 403. Install @strutvane/auth or bind one.',
  })
  return denyAllPermissions()
}

/** The app's class policies, or none with a warning (every widget is then hidden: fail closed). */
function policiesFor(
  app: Pick<Application, 'container' | 'make'>,
  logger: Logger | undefined,
): { readonly policies?: DashboardsPolicies } {
  if (app.container.has(PolicyRegistryToken)) return { policies: app.make(PolicyRegistryToken) }
  logger?.warn('dashboards.no_policy_registry', {
    detail:
      'No policy registry is bound, so every widget is hidden. Boot the app with the framework Application.',
  })
  return {}
}

/** The framework cache store, when caching is on and the app has a cache. */
function cacheFor(
  app: Pick<Application, 'container' | 'make'>,
  cfg: DashboardsConfig,
): { readonly cache?: DashboardsCache; readonly cacheTtl?: number } {
  const ttl = cfg.cacheTtl ?? DEFAULT_CACHE_TTL
  if (ttl <= 0 || !app.container.has(CacheManagerToken)) return {}
  return { cache: app.make(CacheManagerToken).store(cfg.cacheStore), cacheTtl: ttl }
}

/**
 * Add the package catalog with `app.addMessages` when the app has it (the v2 Application, which
 * the framework passes to core providers at run time). Every screen label also carries a
 * fallback, so an app without it still boots; the catalog is what lets an app translate.
 */
function addCatalog(app: object): void {
  const add: unknown = Reflect.get(app, 'addMessages')
  if (typeof add === 'function')
    Reflect.apply(add, app, [defineMessages('en', { ...DASHBOARDS_MESSAGES_EN })])
}

/**
 * The 0.1 fallback: a sidebar entry per dashboard, when the app has a navigation registry but no
 * screen registry (a framework older than 0.5).
 */
function addNavigation(app: object, dashboards: readonly Dashboard[], cfg: DashboardsConfig): void {
  const navigation: unknown = Reflect.get(app, 'navigation')
  if (!isNavigation(navigation)) return
  const uiPath = cfg.uiPath ?? '/dashboards'
  for (const dashboard of dashboards)
    navigation.add({
      name: `dashboards.${dashboard.name}`,
      label: dashboard.label,
      path: `${uiPath}/${dashboard.name}`,
      icon: dashboard.icon,
      group: cfg.navigationGroup ?? 'Dashboards',
      order: dashboard.order,
      permission: dashboard.permission,
    })
}

function isNavigation(value: unknown): value is NavigationLike {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'add') === 'function'
  )
}

const KNOWN = [
  'enabled',
  'path',
  'uiPath',
  'navigation',
  'navigationGroup',
  'cacheTtl',
  'cacheStore',
  'maxRows',
  'rateLimit',
  'maxConcurrent',
  'timeoutMs',
] as const

/**
 * Read and check `config('dashboards')`. Absent is fine (the defaults); a wrong type or an unknown
 * key is a boot error naming the setting.
 *
 * @example
 * readConfig({ settings: { dashboards: { cacheTtl: 60 } } }) // { cacheTtl: 60 }
 */
export function readConfig(app: Pick<Application, 'settings'>): DashboardsConfig {
  const value: unknown = Reflect.get(app.settings, CONFIG_KEY)
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('config/dashboards.ts must export an object (use defineConfig).')
  const raw = value as Readonly<Record<string, unknown>>
  const known: ReadonlySet<string> = new Set(KNOWN)
  for (const key of Object.keys(raw))
    if (!known.has(key))
      throw new TypeError(
        `config/dashboards.ts: unknown setting "${key}". Known: ${KNOWN.join(', ')}.`,
      )
  const out: { -readonly [K in keyof DashboardsConfig]: DashboardsConfig[K] } = {}
  const bool = (name: 'enabled' | 'navigation'): void => {
    const v = raw[name]
    if (v === undefined) return
    if (typeof v !== 'boolean') throw setting(name, 'true or false')
    out[name] = v
  }
  const path = (name: 'path' | 'uiPath'): void => {
    const v = raw[name]
    if (v === undefined) return
    if (
      typeof v !== 'string' ||
      !/^\/[A-Za-z0-9/_-]{0,100}$/.test(v) ||
      v.endsWith('/') ||
      v.includes('//')
    )
      throw setting(name, 'a path such as /api/_dashboards (letters, digits, /, _ and -)')
    out[name] = v
  }
  const whole = (
    name: 'cacheTtl' | 'maxRows' | 'maxConcurrent' | 'timeoutMs',
    low: number,
    high: number,
  ): void => {
    const v = raw[name]
    if (v === undefined) return
    if (!isWhole(v, low, high)) throw setting(name, `a whole number from ${low} to ${high}`)
    out[name] = v
  }
  bool('enabled')
  bool('navigation')
  path('path')
  path('uiPath')
  checkDedicatedPath(out.path ?? DEFAULT_BASE_PATH, out.uiPath ?? '/dashboards')
  whole('cacheTtl', 0, 86_400)
  whole('maxRows', 1, 5_000_000)
  whole('maxConcurrent', 1, 1000)
  whole('timeoutMs', 100, 600_000)
  for (const name of ['cacheStore', 'navigationGroup'] as const) {
    const v = raw[name]
    if (v === undefined) continue
    if (typeof v !== 'string' || v === '' || v.length > 100)
      throw setting(name, 'a non-empty string')
    out[name] = v
  }
  const rate = raw['rateLimit']
  if (rate !== undefined) {
    if (rate !== false && !isWhole(rate, 1, 100_000))
      throw setting('rateLimit', 'requests per actor per minute, 1 to 100000, or false')
    out.rateLimit = rate
  }
  return out
}

/**
 * Paths the endpoints must never take: they belong to the app or the framework, and the hook runs
 * before routing, so a prefix here would answer (and shadow) every route under it.
 */
const RESERVED_PATHS: readonly string[] = [
  '/api',
  '/api/v1',
  '/api/auth',
  '/auth',
  '/admin',
  '/assets',
  '/storage',
  '/.well-known',
  '/up',
  '/health',
  '/login',
  '/logout',
]

/**
 * The endpoints need a path of their own: its last segment starts with `_` (`/api/_dashboards`,
 * `/_dashboards`), which no generated resource route uses, so it can't shadow `/api/<resource>`;
 * it is not a reserved prefix (or a parent of one); and it is neither inside nor around the UI
 * path (the sidebar links there).
 *
 * @example
 * checkDedicatedPath('/api/_dashboards', '/dashboards') // fine
 */
function checkDedicatedPath(path: string, uiPath: string): void {
  const lower = path.toLowerCase()
  const within = (a: string, b: string): boolean => a === b || b.startsWith(`${a}/`)
  const last = lower.slice(lower.lastIndexOf('/') + 1)
  if (
    !/^_[a-z0-9][a-z0-9_-]*$/.test(last) ||
    RESERVED_PATHS.some((reserved) => within(lower, reserved))
  )
    throw setting(
      'path',
      `a dedicated path such as ${DEFAULT_BASE_PATH}, not "${path}" (it would shadow other routes)`,
    )
  if (within(lower, uiPath.toLowerCase()) || within(uiPath.toLowerCase(), lower))
    throw setting('path', `a path apart from uiPath "${uiPath}"`)
}

function isWhole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high
}

function setting(name: string, expected: string): TypeError {
  return new TypeError(`config/dashboards.ts: "${name}" must be ${expected}.`)
}

/** The provider with default options (dashboards from {@link DashboardsToken}). */
const dashboardsProvider: Provider = createDashboardsProvider()
export default dashboardsProvider
