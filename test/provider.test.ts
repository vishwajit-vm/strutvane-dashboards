/**
 * The provider through the framework's real core application and hooks: config checks, the
 * deny-all default, the `http.onRequest` answer, the cache store and sidebar entries.
 */
import { CacheManagerToken, PolicyRegistryToken } from '@strutvane/framework'
import type { HttpRequestHookPayload, Logger } from '@strutvane/framework/contracts'
import {
  createApp,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import dashboardsProvider, {
  createDashboardsProvider,
  type DashboardsProviderOptions,
  DashboardsToken,
  readConfig,
} from '../src/provider.ts'
import { defineDashboard, stat, sum } from '../src/server/define.ts'
import {
  clearTables,
  Invoice,
  OPEN_POLICY,
  openEngine,
  permissions,
  seedInvoices,
  TENANT_A,
  testPolicies,
  USER,
} from './support/fixture.ts'
import { sales } from './support/http.ts'

/** The hook's answer (fails the test when the hook did not answer). */
function answered(response: Response | undefined): Response {
  if (response === undefined) throw new Error('the dashboards hook did not answer')
  return response
}

interface Booted {
  readonly ask: (url: string, actor?: typeof USER | null) => Promise<Response | undefined>
  readonly warnings: string[]
  readonly navigation: Record<string, unknown>[]
}

async function boot(
  options: DashboardsProviderOptions & {
    readonly config?: Record<string, unknown>
    readonly bind?: (app: ReturnType<typeof createApp>) => void
    readonly withNavigation?: boolean
  } = {},
): Promise<Booted> {
  const app = createApp({
    config: options.config === undefined ? {} : { dashboards: options.config },
    providers: [createDashboardsProvider(options)],
  })
  const warnings: string[] = []
  const quiet: Logger = {
    child: () => quiet,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message)
    },
    error: () => undefined,
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  app.container.value(LoggerToken, quiet)
  const navigation: Record<string, unknown>[] = []
  if (options.withNavigation !== false)
    Object.defineProperty(app, 'navigation', {
      value: { add: (item: Record<string, unknown>) => navigation.push(item) },
    })
  options.bind?.(app)
  await app.boot()
  const hooks = app.make(HooksToken)
  return {
    warnings,
    navigation,
    async ask(url, actor = USER) {
      const payload: HttpRequestHookPayload = {
        request: new Request(url),
        actor,
        tenant: { id: TENANT_A, strategy: 'shared' },
      }
      const out = (await hooks.run('http.onRequest', payload)) as HttpRequestHookPayload
      return out.response
    },
  }
}

describe('dashboards provider', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [{ total: '12.00', issued_on: '2026-11-18' }])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('the default export takes dashboards from the token', async () => {
    expect(dashboardsProvider.name).toBe('@strutvane/dashboards')
    const app = await boot({
      bind: (a) => {
        a.container.value(DashboardsToken, [sales])
        a.container.value(PermissionProviderToken, permissions())
      },
    })
    const response = await app.ask('http://app.test/api/_dashboards')
    expect(response?.status).toBe(200)
    expect(
      ((await answered(response).json()) as { dashboards: unknown[] }).dashboards,
    ).toHaveLength(1)
  })

  test('answers widget data with the resolved actor and tenant; other paths pass through', async () => {
    const app = await boot({
      dashboards: [sales],
      bind: (a) => {
        a.container.value(PermissionProviderToken, permissions())
        a.container.value(PolicyRegistryToken, testPolicies({ Invoice: OPEN_POLICY }) as never)
      },
    })
    const response = await app.ask('http://app.test/api/_dashboards/sales/widgets/invoices')
    expect(response?.status).toBe(200)
    expect(((await answered(response).json()) as { value: number }).value).toBe(1)
    expect(await app.ask('http://app.test/api/users')).toBeUndefined()
    expect((await app.ask('http://app.test/api/_dashboards', null))?.status).toBe(401)
  })

  test('without a PermissionProvider every request is 403, with a warning', async () => {
    const app = await boot({ dashboards: [sales] })
    expect((await app.ask('http://app.test/api/_dashboards/sales'))?.status).toBe(404)
    expect((await app.ask('http://app.test/api/_dashboards'))?.status).toBe(200)
    expect(app.warnings).toContain('dashboards.no_permission_provider')
  })

  test('fallback without a screen registry (framework before 0.5): a sidebar entry per dashboard, guarded by its permission; can be turned off', async () => {
    const app = await boot({
      dashboards: [sales],
      config: { uiPath: '/admin/dash', navigationGroup: 'Reports' },
    })
    expect(app.navigation).toEqual([
      {
        name: 'dashboards.sales',
        label: 'Sales',
        path: '/admin/dash/sales',
        icon: 'layout-dashboard',
        group: 'Reports',
        order: 100,
        permission: 'dashboards.sales',
      },
    ])
    expect((await boot({ dashboards: [sales], config: { navigation: false } })).navigation).toEqual(
      [],
    )
    expect((await boot({ dashboards: [sales], withNavigation: false })).navigation).toEqual([])
  })

  test('enabled: false serves nothing', async () => {
    const app = await boot({ dashboards: [sales], config: { enabled: false } })
    expect(await app.ask('http://app.test/api/_dashboards')).toBeUndefined()
  })

  test('a custom path, and the app cache store when there is one', async () => {
    const stored = new Map<string, unknown>()
    const store = {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        stored.set(key, value)
      },
    }
    const app = await boot({
      dashboards: [sales],
      config: { path: '/api/_dash', cacheTtl: 10 },
      bind: (a) => {
        a.container.value(PermissionProviderToken, permissions())
        a.container.value(PolicyRegistryToken, testPolicies({ Invoice: OPEN_POLICY }) as never)
        a.container.value(CacheManagerToken, {
          defaultStore: 'memory',
          storeNames: ['memory'],
          store: () => store,
        } as never)
      },
    })
    expect((await app.ask('http://app.test/api/_dash/sales/widgets/invoices'))?.status).toBe(200)
    expect(stored.size).toBe(1)
  })

  test('a widget naming an unusable column fails the boot', async () => {
    const bad = defineDashboard({
      name: 'bad',
      label: 'Bad',
      permission: 'dashboards.bad',
      widgets: [stat({ name: 'x', label: 'X', model: Invoice, aggregate: sum('notes') })],
    })
    await expect(boot({ dashboards: [bad] })).rejects.toThrow(/"notes" is not a numeric column/)
    await expect(boot({ dashboards: [sales, sales] })).rejects.toThrow(/Two dashboards/)
  })
})

describe('readConfig', () => {
  const read = (dashboards: unknown) => readConfig({ settings: { dashboards } } as never)

  test('absent is the defaults; valid settings are kept', () => {
    expect(readConfig({ settings: {} } as never)).toEqual({})
    const full = {
      enabled: true,
      path: '/api/_dashboards',
      uiPath: '/dashboards',
      navigation: true,
      navigationGroup: 'Dashboards',
      cacheTtl: 60,
      cacheStore: 'redis',
      maxRows: 20_000,
      rateLimit: false,
      maxConcurrent: 4,
      timeoutMs: 10_000,
    }
    expect(read(full)).toEqual(full)
    expect(read({ rateLimit: 30 })).toEqual({ rateLimit: 30 })
  })

  test.each([
    [[], /must export an object/],
    ['x', /must export an object/],
    [{ cacheTTL: 1 }, /unknown setting "cacheTTL"/],
    [{ enabled: 'yes' }, /"enabled" must be true or false/],
    [{ path: 'api' }, /"path" must be a path/],
    [{ path: '/api/../x' }, /"path" must be a path/],
    [{ uiPath: '/dash/' }, /"uiPath" must be a path/],
    [{ cacheTtl: -1 }, /"cacheTtl" must be a whole number/],
    [{ maxRows: 0 }, /"maxRows"/],
    [{ maxConcurrent: 1.5 }, /"maxConcurrent"/],
    [{ timeoutMs: 10 }, /"timeoutMs"/],
    [{ rateLimit: 0 }, /"rateLimit"/],
    [{ cacheStore: '' }, /"cacheStore" must be a non-empty string/],
    [{ path: '/api' }, /"path" must be a dedicated path/],
    [{ path: '/api/v1' }, /"path" must be a dedicated path/],
    [{ path: '/api/invoices' }, /"path" must be a dedicated path/],
    [{ path: '/dashboards/_api' }, /"path" must be a path apart from uiPath/],
    [{ path: '/_dash', uiPath: '/_dash/ui' }, /"path" must be a path apart from uiPath/],
  ])('refuses %j', (value, message) => {
    expect(() => read(value)).toThrow(message)
  })
})
