/**
 * The dashboards' admin screens (RFC-0016 §4.2) in the framework's real manifest
 * (`/.well-known/strutvane.json`, built by the v2 `Application` per request and per actor):
 *
 * - one `widget-grid` screen per dashboard, with the RFC's entry and catalog-key labels;
 * - served only to actors the app's PermissionProvider grants the dashboard's permission (deny by
 *   default: no provider, a guest, an actor without the grant, a tenant member without it);
 * - registered in `boot()` only while the package is enabled, with no navigation fallback then;
 * - settings (`uiPath`, `path`, `navigation`, `navigationGroup`, `cacheTtl`) shape the entry;
 * - mistakes stop the boot with a fix (path conflict, a name too long for a screen id).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Application, DatabaseManagerToken, defineConfig } from '@strutvane/framework'
import {
  type Actor,
  type LogFields,
  type Logger,
  MANIFEST_PATH,
  type PermissionProvider,
  type ResourceManifest,
} from '@strutvane/framework/contracts'
import {
  defineMessages,
  defineProvider,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import { configureOrm, Model, registerSchema } from '@strutvane/framework/database'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDashboardsProvider, type DashboardsConfig } from '../src/provider.ts'
import { clip, dashboardScreen, refreshSeconds } from '../src/screens.ts'
import type { DashboardModel } from '../src/server/columns.ts'
import {
  count,
  type Dashboard,
  DashboardsDefinitionError,
  defineDashboard,
  stat,
  sum,
  trend,
} from '../src/server/define.ts'
import { Invoice, permissions, snapshot, TENANT_A } from './support/fixture.ts'
import { ops, sales } from './support/http.ts'

const ADMIN: Actor = { id: '1', type: 'user', roles: ['admin'], attrs: {} }
const MEMBER: Actor = { id: '2', type: 'user', roles: [], attrs: {} }
const TENANT_MEMBER: Actor = { id: '3', type: 'user', roles: [], tenantId: TENANT_A, attrs: {} }

/** Grants per actor id (exact permission names). */
function grants(table: Readonly<Record<string, readonly string[]>>): PermissionProvider {
  return {
    can: async (actor, permission) => {
      const allowed = actor !== null && (table[actor.id] ?? []).includes(permission)
      return { allowed, reason: allowed ? 'allow:test' : 'default-deny' }
    },
    filterFor: async () => ({ op: 'false' }),
  }
}

/** A logger that keeps warnings and errors. */
function memoryLogger(): Logger & {
  readonly warnings: { message: string; fields?: LogFields }[]
  readonly errors: { message: string; fields?: LogFields }[]
} {
  const warnings: { message: string; fields?: LogFields }[] = []
  const errors: { message: string; fields?: LogFields }[] = []
  const logger: Logger & { readonly warnings: typeof warnings; readonly errors: typeof errors } = {
    warnings,
    errors,
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message, fields) => {
      warnings.push({ message, ...(fields === undefined ? {} : { fields }) })
    },
    error: (message, fields) => {
      errors.push({ message, ...(fields === undefined ? {} : { fields }) })
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

const temps: string[] = []
const apps: Application[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.shutdown().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface ScreensApp {
  readonly app: Application
  readonly logger: ReturnType<typeof memoryLogger>
  manifest(actor?: Actor | null, headers?: Record<string, string>): Promise<ResourceManifest>
  ids(actor?: Actor | null): Promise<string[]>
}

type Routing = Parameters<ReturnType<typeof Application.configure>['withRouting']>[0]

/** A real v2 Application (APP_ENV=testing, so the test client may act as an actor), booted. */
async function screensApp(
  options: {
    readonly dashboards?: readonly Dashboard[]
    readonly config?: DashboardsConfig
    readonly permissions?: PermissionProvider | null
    readonly routing?: Routing
    readonly before?: (app: Application) => void
    /** `APP_ENV` (default `testing`, so the test client may act as an actor). */
    readonly appEnv?: string
    /** `config/tenancy.ts`, when given. */
    readonly tenancy?: Readonly<Record<string, unknown>>
    /** Providers registered before the dashboards provider. */
    readonly providers?: readonly Provider[]
  } = {},
): Promise<ScreensApp> {
  const basePath = mkdtempSync(join(tmpdir(), 'dashboards-screens-'))
  temps.push(basePath)
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  let builder = Application.configure({
    basePath,
    env: {
      APP_NAME: 'Dashboards Test',
      APP_ENV: options.appEnv ?? 'testing',
      APP_DEBUG: 'false',
      APP_URL: 'http://localhost',
      APP_KEY: `base64:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`,
    },
  })
    .withConfig({
      app: defineConfig((reader) => ({
        name: reader.string('APP_NAME', 'app'),
        env: reader.string('APP_ENV', 'production'),
        debug: reader.boolean('APP_DEBUG', false),
        url: reader.string('APP_URL', 'http://localhost'),
        key: reader.string('APP_KEY', ''),
      })),
      ...(options.config === undefined
        ? {}
        : { dashboards: defineConfig(() => ({ ...options.config })) }),
      ...(options.tenancy === undefined
        ? {}
        : { tenancy: defineConfig(() => ({ ...options.tenancy })) }),
    })
    .withProviders([
      ...(options.providers ?? []),
      createDashboardsProvider({ dashboards: options.dashboards ?? [sales, ops] }),
    ])
  if (options.routing !== undefined) builder = builder.withRouting(options.routing)
  const app = builder.create()
  apps.push(app)
  const logger = memoryLogger()
  app.container.value(LoggerToken, logger)
  const provider =
    options.permissions === undefined
      ? grants({ '1': ['dashboards.sales', 'dashboards.ops'], '3': ['dashboards.sales'] })
      : options.permissions
  if (provider !== null) app.container.value(PermissionProviderToken, provider)
  options.before?.(app)
  await app.boot()
  const manifest = async (
    actor: Actor | null = ADMIN,
    headers: Record<string, string> = {},
  ): Promise<ResourceManifest> => {
    const response = await app.handle(
      new Request(`http://localhost${MANIFEST_PATH}`, { headers }),
      {
        ip: '127.0.0.1',
        testing: actor === null ? {} : { actor },
      },
    )
    expect(response.status).toBe(200)
    return (await response.json()) as ResourceManifest
  }
  return {
    app,
    logger,
    manifest,
    ids: async (actor = ADMIN) => ((await manifest(actor)).screens ?? []).map((s) => s.id),
  }
}

describe('the served screens (RFC-0016 §4.2)', () => {
  it('one widget-grid screen per dashboard, as the RFC declares it, sorted by group, order, id', async () => {
    const { manifest } = await screensApp()
    const body = await manifest()
    expect(body.screensVersion).toBe(1)
    expect(body.screens).toEqual([
      {
        id: 'dashboards.ops',
        type: 'widget-grid',
        typeVersion: 1,
        path: '/dashboards/ops',
        title: 'Operations',
        nav: { group: 'Dashboards', icon: 'layout-dashboard', order: 1 },
        layout: { endpoint: '/api/_dashboards/ops' },
        refresh: { seconds: 60 },
      },
      {
        id: 'dashboards.sales',
        type: 'widget-grid',
        typeVersion: 1,
        path: '/dashboards/sales',
        title: 'Sales',
        nav: { group: 'Dashboards', icon: 'layout-dashboard', order: 100 },
        layout: { endpoint: '/api/_dashboards/sales' },
        refresh: { seconds: 60 },
      },
    ])
    // The permission stays on the server, and no 0.1 navigation entry is added any more.
    expect(JSON.stringify(body)).not.toMatch(/permission|audience/)
    expect(body).not.toHaveProperty('navigation')
  })

  it('a description is served when the dashboard has one', async () => {
    const described = defineDashboard({
      name: 'revenue',
      label: 'Revenue',
      description: 'Money in, by week.',
      permission: 'dashboards.sales',
      widgets: [],
    })
    const { manifest } = await screensApp({ dashboards: [described] })
    expect((await manifest()).screens?.[0]).toMatchObject({ description: 'Money in, by week.' })
  })
})

describe('who sees a dashboard screen: deny by default', () => {
  it('only actors granted its permission, platform or tenant (audience any)', async () => {
    const { ids } = await screensApp()
    expect(await ids(ADMIN)).toEqual(['dashboards.ops', 'dashboards.sales'])
    // A tenant member with dashboards.sales only.
    expect(await ids(TENANT_MEMBER)).toEqual(['dashboards.sales'])
    // No grant at all.
    expect(await ids(MEMBER)).toEqual([])
    // A guest.
    expect(await ids(null)).toEqual([])
  })

  it('a tenant member without the grant sees none', async () => {
    const { ids } = await screensApp({ permissions: grants({ '1': ['dashboards.sales'] }) })
    expect(await ids(TENANT_MEMBER)).toEqual([])
  })

  it('no PermissionProvider bound: nobody, not even an admin, and no screens member at all', async () => {
    const { manifest } = await screensApp({ permissions: null })
    const body = await manifest(ADMIN)
    expect(body).not.toHaveProperty('screens')
    expect(body).not.toHaveProperty('screensVersion')
  })

  it('a provider that throws hides the screens only; the manifest still answers', async () => {
    const { manifest } = await screensApp({ permissions: permissions({ broken: true }) })
    const body = await manifest(ADMIN)
    expect(body.screens).toBeUndefined()
    expect(Array.isArray(body.resources)).toBe(true)
  })

  it('a wildcard grant the provider allows is the provider’s decision (served)', async () => {
    const { ids } = await screensApp({ permissions: permissions() })
    expect(await ids(MEMBER)).toEqual(['dashboards.ops', 'dashboards.sales'])
  })
})

describe('registration: in boot(), only while enabled', () => {
  it('enabled: false registers nothing (and adds no navigation)', async () => {
    const { manifest } = await screensApp({ config: { enabled: false } })
    const body = await manifest(ADMIN)
    expect(body).not.toHaveProperty('screens')
    expect(body).not.toHaveProperty('navigation')
  })

  it('no dashboards: no screens', async () => {
    const { manifest } = await screensApp({ dashboards: [] })
    expect(await manifest(ADMIN)).not.toHaveProperty('screens')
  })

  it('register() touches nothing: the screens come from boot()', () => {
    const touched: string[] = []
    const app = new Proxy(
      {},
      {
        get: (_target, property) => {
          touched.push(String(property))
          return undefined
        },
      },
    )
    createDashboardsProvider({ dashboards: [sales] }).register?.(app as never)
    expect(touched).toEqual([])
  })

  it('the registry is frozen after boot', async () => {
    const { app } = await screensApp()
    expect(() =>
      app
        .make(ScreenRegistryToken)
        .for('@strutvane/dashboards')
        .add({
          audience: 'any',
          permission: 'dashboards.late',
          screen: dashboardScreen(ops, { uiPath: '/late' }),
        }),
    ).toThrow(/after|frozen/i)
  })
})

describe('settings shape the entries', () => {
  it('uiPath, path, navigationGroup and cacheTtl', async () => {
    const { manifest } = await screensApp({
      dashboards: [sales],
      config: {
        uiPath: '/admin/dash',
        path: '/api/_dash',
        navigationGroup: 'Reports',
        cacheTtl: 300,
      },
    })
    expect((await manifest()).screens).toEqual([
      expect.objectContaining({
        path: '/admin/dash/sales',
        nav: { group: 'Reports', icon: 'layout-dashboard', order: 100 },
        layout: { endpoint: '/api/_dash/sales' },
        refresh: { seconds: 300 },
      }),
    ])
  })

  it('navigation: false keeps the screen but leaves it out of the sidebar', async () => {
    const { manifest } = await screensApp({ dashboards: [sales], config: { navigation: false } })
    const screen = (await manifest()).screens?.[0]
    expect(screen?.id).toBe('dashboards.sales')
    expect(screen).not.toHaveProperty('nav')
  })

  it('a path with an empty segment is refused at boot, naming the setting', async () => {
    await expect(screensApp({ config: { uiPath: '/admin//dash' } })).rejects.toThrow(/uiPath/)
    await expect(screensApp({ config: { path: '/api//_dash' } })).rejects.toThrow(/"path"/)
  })

  it('refresh follows the cache TTL, never under 30 s', () => {
    expect(refreshSeconds(undefined)).toBe(60)
    expect(refreshSeconds(0)).toBe(60)
    expect(refreshSeconds(10)).toBe(30)
    expect(refreshSeconds(30)).toBe(30)
    expect(refreshSeconds(86_400)).toBe(86_400)
  })
})

describe('labels: catalog keys with the definition as fallback', () => {
  it("the app's catalog translates a dashboard title per request locale", async () => {
    const { manifest } = await screensApp({
      dashboards: [sales],
      before: (app) =>
        app.addMessages(
          defineMessages('de', {
            'dashboards.dashboard.sales.title': 'Umsatz',
            'dashboards.nav.group': 'Übersichten',
          }),
        ),
    })
    expect((await manifest(ADMIN)).screens?.[0]).toMatchObject({
      title: 'Sales',
      nav: { group: 'Dashboards' },
    })
    expect((await manifest(ADMIN, { 'accept-language': 'de' })).screens?.[0]).toMatchObject({
      title: 'Umsatz',
      nav: { group: 'Übersichten' },
    })
  })

  it('long labels are clipped to the served caps instead of failing the boot', async () => {
    const long = defineDashboard({
      name: 'long',
      label: 'L'.repeat(150),
      description: 'D'.repeat(400),
      permission: 'dashboards.sales',
      widgets: [],
    })
    const { manifest } = await screensApp({
      dashboards: [long],
      config: { navigationGroup: 'G'.repeat(90) },
    })
    const screen = (await manifest()).screens?.[0] as Record<string, unknown> & {
      nav: { group: string }
    }
    expect([...String(screen['title'])]).toHaveLength(80)
    expect(String(screen['title']).endsWith('…')).toBe(true)
    expect([...String(screen['description'])]).toHaveLength(200)
    expect([...screen.nav.group]).toHaveLength(40)
    expect(clip('short', 10)).toBe('short')
    expect(clip('😀😀😀', 2)).toBe('😀…')
  })

  it('an icon that is not an icon name is left out, with a warning', async () => {
    const odd = defineDashboard({
      name: 'odd',
      label: 'Odd',
      permission: 'dashboards.sales',
      icon: 'Layout Dashboard',
      widgets: [],
    })
    const { manifest, logger } = await screensApp({ dashboards: [odd] })
    expect((await manifest()).screens?.[0]).toMatchObject({
      nav: { group: 'Dashboards', order: 100 },
    })
    expect((await manifest()).screens?.[0]?.nav).not.toHaveProperty('icon')
    expect(logger.warnings.map((w) => w.message)).toContain('dashboards.icon_dropped')
  })
})

describe('mistakes stop the boot with a fix', () => {
  it('a GET route at a dashboard screen path: screen_path_conflict (move uiPath)', async () => {
    const routing = {
      web: (router: { get: (path: string, action: () => Response) => unknown }) => {
        router.get('/dashboards/sales', () => Response.json({ mine: true }))
      },
    } as unknown as Routing
    await expect(screensApp({ dashboards: [sales], routing })).rejects.toMatchObject({
      code: 'screen_path_conflict',
    })
    const moved = await screensApp({ dashboards: [sales], routing, config: { uiPath: '/reports' } })
    expect(await moved.ids()).toEqual(['dashboards.sales'])
  })

  it('a name too long for a screen id names the limit', async () => {
    const name = `d${'x'.repeat(53)}`
    const tooLong = defineDashboard({
      name,
      label: 'Long',
      permission: 'dashboards.sales',
      widgets: [],
    })
    await expect(screensApp({ dashboards: [tooLong] })).rejects.toMatchObject({
      cause: expect.any(DashboardsDefinitionError),
    })
    await expect(screensApp({ dashboards: [tooLong] })).rejects.toThrow(/53 characters/)
    const fits = defineDashboard({
      name: name.slice(0, 53),
      label: 'Fits',
      permission: 'dashboards.sales',
      widgets: [],
    })
    expect(await (await screensApp({ dashboards: [fits] })).ids()).toEqual([
      `dashboards.${name.slice(0, 53)}`,
    ])
  })
})

describe('widget display (RFC-0016 §3.6)', () => {
  it('stat → stat, trend → line by default or bar with chart, table → table', () => {
    expect(sales.widgets.map((w) => [w.kind, w.display])).toEqual([
      ['stat', 'stat'],
      ['stat', 'stat'],
      ['trend', 'line'],
      ['table', 'table'],
    ])
    const bars = trend({
      name: 'bars',
      label: 'Bars',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      interval: 'day',
      periods: ['7d'],
      chart: 'bar',
    })
    expect(bars.display).toBe('bar')
    expect(stat({ name: 's', label: 'S', model: Invoice, aggregate: count() }).display).toBe('stat')
  })

  it('an unknown chart is a definition error', () => {
    expect(() =>
      trend({
        name: 'pie',
        label: 'Pie',
        model: Invoice,
        aggregate: count(),
        dateField: 'issued_on',
        interval: 'day',
        periods: ['7d'],
        chart: 'pie' as never,
      }),
    ).toThrow(/chart must be 'line' or 'bar'/)
  })
})

describe('a widget that does not fit its model, in the real Application', () => {
  // The schema the migrations would leave (no database needed: only the columns are checked).
  const bad = stat({ name: 'bad', label: 'Bad', model: Invoice, aggregate: sum('country') })
  const withBad = defineDashboard({
    name: 'content',
    label: 'Content',
    permission: 'dashboards.sales',
    widgets: [bad, stat({ name: 'good', label: 'Good', model: Invoice, aggregate: count() })],
  })

  it('is switched off: the app boots and the dashboard keeps its screen', async () => {
    registerSchema(snapshot)
    const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { ids, logger } = await screensApp({ dashboards: [withBad, ops] })
      expect(await ids()).toEqual(['dashboards.ops', 'dashboards.content'])
      expect(logger.errors.map((e) => e.message)).toEqual(['dashboards.widget_invalid'])
      expect(logger.errors[0]?.fields).toMatchObject({ dashboard: 'content', widget: 'bad' })
      // APP_ENV=testing: logged only, nothing printed.
      expect(printed).not.toHaveBeenCalled()
    } finally {
      printed.mockRestore()
    }
  })

  it("APP_ENV=local from the app's own environment (not the process) also prints it, framed", async () => {
    registerSchema(snapshot)
    const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await screensApp({ dashboards: [withBad], appEnv: 'local' })
      expect(printed).toHaveBeenCalledTimes(1)
      const text = String(printed.mock.calls[0]?.[0])
      expect(text).toContain('widget "bad" of dashboard "content" is invalid')
      expect(text).toMatch(/Defined at: test\/screens\.test\.ts:\d+:\d+/)
    } finally {
      printed.mockRestore()
    }
  })
})

describe('tenancy in the real Application decides whether users may be read', () => {
  const userOptions = {} as const
  /** The skeleton's users table: shared by every team (`{ global: true }`). */
  class User extends Model('users' as 'invoices', userOptions) {}
  const users: DashboardModel = User
  const people = defineDashboard({
    name: 'people',
    label: 'People',
    permission: 'dashboards.sales',
    widgets: [stat({ name: 'new_users', label: 'New users', model: users, aggregate: count() })],
  })
  const withUsers = () =>
    registerSchema({
      ...snapshot,
      tables: {
        ...snapshot.tables,
        users: {
          name: 'users',
          global: true,
          columns: [
            { name: 'id', kind: 'id', nullable: false },
            { name: 'created_at', kind: 'timestamp', nullable: true },
          ],
          indexes: [],
        },
      },
    })
  const shared = (logger: ReturnType<typeof memoryLogger>) =>
    logger.errors.filter(
      (e) =>
        e.message === 'dashboards.widget_invalid' &&
        String(e.fields?.['error']).includes('shared by every tenant'),
    )

  it('tenancy on in config/tenancy.ts: tenantColumn() is set and users widgets are switched off', async () => {
    withUsers()
    try {
      const { app, logger } = await screensApp({
        dashboards: [people],
        tenancy: { enabled: true, column: 'team_id' },
      })
      expect(app.make(DatabaseManagerToken).tenantColumn()).toBe('team_id')
      expect(shared(logger)).toHaveLength(1)
    } finally {
      configureOrm({ tenancy: false })
      registerSchema(snapshot)
    }
  })

  it("tenancy turned on with configureOrm in a provider's register(): the same", async () => {
    withUsers()
    const tenancyProvider = defineProvider({
      name: 'test-tenancy',
      register() {
        configureOrm({ tenancy: { column: 'team_id' } })
      },
    })
    try {
      const { app, logger } = await screensApp({
        dashboards: [people],
        providers: [tenancyProvider],
      })
      expect(app.make(DatabaseManagerToken).tenantColumn()).toBe('team_id')
      expect(shared(logger)).toHaveLength(1)
    } finally {
      configureOrm({ tenancy: false })
      registerSchema(snapshot)
    }
  })

  it('control: tenancy off, users widgets stay on', async () => {
    withUsers()
    configureOrm({ tenancy: false })
    try {
      const { app, logger } = await screensApp({ dashboards: [people] })
      expect(app.make(DatabaseManagerToken).tenantColumn()).toBeUndefined()
      expect(shared(logger)).toEqual([])
    } finally {
      registerSchema(snapshot)
    }
  })
})
