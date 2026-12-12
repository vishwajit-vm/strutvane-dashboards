/**
 * The dashboards' admin screens (RFC-0016 §4.2): one `widget-grid` screen per dashboard, which
 * `@strutvane/ui` draws from the layout endpoint (`GET {base}/{dashboard}`) and the widget
 * endpoints. The package ships no UI code of its own.
 *
 * **Who sees a screen:** `audience: 'any'` with the dashboard's `permission`, checked by the
 * framework with the app's `PermissionProvider` (none bound → nobody, in every environment). That
 * is the endpoints' own first rule, so a dashboard the actor may not open never appears in their
 * manifest. Which widgets show is decided per actor by the layout endpoint, as before. Guests never
 * see a dashboard screen.
 *
 * **Labels** are catalog keys with the definition's text as the fallback:
 * - title `dashboards.dashboard.<name>.title` (fallback: the dashboard's `label`);
 * - description `dashboards.dashboard.<name>.description` (fallback: its `description`);
 * - sidebar group `dashboards.nav.group` ("Dashboards"), or, when `navigationGroup` is set,
 *   `dashboards.nav.configured_group` with that text as the fallback.
 * An app translates any of them by defining the key in its own catalog, which always wins.
 *
 * Without a screen registry (a framework older than 0.5) the provider falls back to the 0.1
 * sidebar entries (`app.navigation`).
 *
 * @module
 */
import type {
  Logger,
  ScreenRegistration,
  ScreenText,
  WidgetGridScreen,
} from '@strutvane/framework/contracts'
import { type Application, ScreenRegistryToken } from '@strutvane/framework/core'
import { type Dashboard, DashboardsDefinitionError } from './server/define.ts'
import { DEFAULT_CACHE_TTL } from './server/handler.ts'
import { DEFAULT_BASE_PATH } from './shared/contract.ts'

/** The package name the screens are registered for (it owns the screen id prefix `dashboards`). */
export const DASHBOARDS_PACKAGE = '@strutvane/dashboards'

/** Where the UI shows a dashboard unless `uiPath` says otherwise. */
export const DEFAULT_UI_PATH = '/dashboards'

/** The most characters of a screen id (`dashboards.<name>`), set by the framework. */
const MAX_SCREEN_ID = 64

/** The served length caps of the framework, in characters (RFC-0016 §3.1). */
const CAPS = { title: 80, description: 200, group: 40 } as const

/** Icon names the framework serves (Tabler names, decision #57). */
const ICON = /^[a-z0-9-]{1,40}$/

/** The settings the screens depend on (a slice of `config/dashboards.ts`). */
export interface DashboardScreenSettings {
  /** URL prefix of the JSON endpoints. Default `/api/_dashboards`. */
  readonly path?: string
  /** Where the UI shows the dashboards. Default `/dashboards`. */
  readonly uiPath?: string
  /** `false`: no sidebar entry (the screen is reachable by link only). Default `true`. */
  readonly navigation?: boolean
  /** Sidebar group heading. Default "Dashboards" (from the catalog). */
  readonly navigationGroup?: string
  /** Seconds a widget result is cached; the screen refreshes no faster. Default 60. */
  readonly cacheTtl?: number
}

/**
 * `text` cut to `max` characters (code points, as the framework counts), ending in `…` when cut,
 * so a long label is a valid fallback instead of a boot error.
 *
 * @example
 * clip('Quarterly revenue by region', 10) // 'Quarterly…'
 */
export function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

/**
 * How often the screen re-fetches its widgets: the cache TTL (a sooner fetch would only read the
 * cache), at least the framework's minimum of 30 s; 60 s when caching is off.
 *
 * @example
 * refreshSeconds(0) // 60
 * refreshSeconds(300) // 300
 */
export function refreshSeconds(cacheTtl: number | undefined): number {
  const ttl = cacheTtl ?? DEFAULT_CACHE_TTL
  return ttl > 0 ? Math.max(30, ttl) : DEFAULT_CACHE_TTL
}

/**
 * The screen entry of one dashboard. Pure: the same dashboard and settings give the same entry.
 * The icon is left out when it isn't an icon name the framework serves (`onDroppedIcon` is told).
 *
 * @throws DashboardsDefinitionError when `dashboards.<name>` is longer than a screen id may be
 *
 * @example
 * dashboardScreen(sales, {}).path // '/dashboards/sales'
 */
export function dashboardScreen(
  dashboard: Dashboard,
  settings: DashboardScreenSettings,
  onDroppedIcon: (dashboard: Dashboard) => void = () => undefined,
): WidgetGridScreen<ScreenText> {
  const id = `dashboards.${dashboard.name}`
  if (id.length > MAX_SCREEN_ID)
    throw new DashboardsDefinitionError(
      `dashboard "${dashboard.name}": its admin screen id "${id}" is longer than ${MAX_SCREEN_ID} characters. Shorten the name to ${MAX_SCREEN_ID - 'dashboards.'.length} characters or fewer.`,
    )
  const key = `dashboards.dashboard.${dashboard.name}`
  const group: ScreenText =
    settings.navigationGroup === undefined
      ? { key: 'dashboards.nav.group', fallback: 'Dashboards' }
      : {
          key: 'dashboards.nav.configured_group',
          fallback: clip(settings.navigationGroup, CAPS.group),
        }
  const icon = ICON.test(dashboard.icon) ? dashboard.icon : undefined
  if (icon === undefined) onDroppedIcon(dashboard)
  return {
    id,
    type: 'widget-grid',
    typeVersion: 1,
    path: `${settings.uiPath ?? DEFAULT_UI_PATH}/${dashboard.name}`,
    title: { key: `${key}.title`, fallback: clip(dashboard.label, CAPS.title) },
    ...(dashboard.description === null
      ? {}
      : {
          description: {
            key: `${key}.description`,
            fallback: clip(dashboard.description, CAPS.description),
          },
        }),
    ...(settings.navigation === false
      ? {}
      : { nav: { group, ...(icon === undefined ? {} : { icon }), order: dashboard.order } }),
    layout: { endpoint: `${settings.path ?? DEFAULT_BASE_PATH}/${dashboard.name}` },
    refresh: { seconds: refreshSeconds(settings.cacheTtl) },
  }
}

/**
 * The registration of one dashboard's screen (see the module docs).
 *
 * @example
 * registry.for(DASHBOARDS_PACKAGE).add(dashboardScreenRegistration(sales, {}))
 */
export function dashboardScreenRegistration(
  dashboard: Dashboard,
  settings: DashboardScreenSettings,
  onDroppedIcon?: (dashboard: Dashboard) => void,
): ScreenRegistration {
  return {
    audience: 'any',
    permission: dashboard.permission,
    screen: dashboardScreen(dashboard, settings, onDroppedIcon),
  }
}

/**
 * Register a screen per dashboard, in `boot()`. Returns `false` (and registers nothing) when the
 * app has no screen registry, so the caller can fall back to navigation entries.
 *
 * @example
 * if (!registerDashboardScreens(app, dashboards, cfg, logger)) addNavigation(app, dashboards, cfg)
 */
export function registerDashboardScreens(
  app: Pick<Application, 'container' | 'make'>,
  dashboards: readonly Dashboard[],
  settings: DashboardScreenSettings,
  logger: Logger | undefined,
): boolean {
  if (!app.container.has(ScreenRegistryToken)) {
    logger?.debug('dashboards.no_screen_registry', {
      detail:
        'No screen registry (framework older than 0.5): dashboards get sidebar entries only. Upgrade @strutvane/framework to 0.5 to see them in @strutvane/ui.',
    })
    return false
  }
  const registrar = app.make(ScreenRegistryToken).for(DASHBOARDS_PACKAGE)
  const dropped = (dashboard: Dashboard): void =>
    logger?.warn('dashboards.icon_dropped', {
      dashboard: dashboard.name,
      detail:
        'The icon is not an icon name (lowercase letters, digits and -, at most 40), so the sidebar shows none. Use a Tabler icon name such as layout-dashboard.',
    })
  for (const dashboard of dashboards)
    registrar.add(dashboardScreenRegistration(dashboard, settings, dropped))
  return true
}
