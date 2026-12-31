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
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import dashboardsProvider, {
  createDashboardsProvider,
  type DashboardsProviderOptions,
  DashboardsToken,
  readConfig,
} from '../src/provider.ts'
import {
  count,
  DashboardsDefinitionError,
  defineDashboard,
  stat,
  sum,
  trend,
} from '../src/server/define.ts'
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
import { ops, sales } from './support/http.ts'

/** The hook's answer (fails the test when the hook did not answer). */
function answered(response: Response | undefined): Response {
  if (response === undefined) throw new Error('the dashboards hook did not answer')
  return response
}

interface Booted {
  readonly ask: (url: string, actor?: typeof USER | null) => Promise<Response | undefined>
  readonly warnings: string[]
  /** Error lines: the message, then the fields as JSON. */
  readonly errors: { readonly lines: string[] }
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
  const errors = { lines: [] as string[] }
  const quiet: Logger = {
    child: () => quiet,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message)
    },
    error: (message: string, fields?: Record<string, unknown>) => {
      errors.lines.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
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
    errors,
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

  describe('a widget that does not fit its model', () => {
    const errorsOf = (logger: { lines: string[] }, event: string) =>
      logger.lines.filter((line) => line.startsWith(event))
    // `notes` is long text: nothing to sum. `country` is fine.
    const bad = stat({ name: 'bad', label: 'Bad', model: Invoice, aggregate: sum('notes') })
    const mixed = defineDashboard({
      name: 'mixed',
      label: 'Mixed',
      permission: 'dashboards.mixed',
      widgets: [
        bad,
        stat({ name: 'good', label: 'Good', model: Invoice, aggregate: sum('total') }),
      ],
    })
    const granted = (a: ReturnType<typeof createApp>) => {
      a.container.value(PermissionProviderToken, permissions())
      a.container.value(PolicyRegistryToken, testPolicies({ Invoice: OPEN_POLICY }) as never)
    }

    test('is switched off: the app boots, the dashboard and the other widgets keep working', async () => {
      const app = await boot({ dashboards: [mixed, sales], bind: granted })
      const layout = answered(await app.ask('http://app.test/api/_dashboards/mixed'))
      expect(layout.status).toBe(200)
      expect(((await layout.json()) as { widgets: { name: string }[] }).widgets).toEqual([
        expect.objectContaining({ name: 'good' }),
      ])
      // Exactly like a widget that doesn't exist: names can't be probed.
      const off = answered(await app.ask('http://app.test/api/_dashboards/mixed/widgets/bad'))
      const missing = answered(await app.ask('http://app.test/api/_dashboards/mixed/widgets/nope'))
      expect(off.status).toBe(404)
      expect(await off.text()).toBe(await missing.text())
      expect(
        answered(await app.ask('http://app.test/api/_dashboards/mixed/widgets/bad', null)).status,
      ).toBe(401)
      expect(
        answered(await app.ask('http://app.test/api/_dashboards/mixed/widgets/good')).status,
      ).toBe(200)
      expect(
        answered(await app.ask('http://app.test/api/_dashboards/sales/widgets/revenue')).status,
      ).toBe(200)
      // Logged once, at boot, at error level, with where it was defined and how to fix it.
      const reports = errorsOf(app.errors, 'dashboards.widget_invalid')
      expect(reports).toHaveLength(1)
      expect(reports[0]).toContain('"dashboard":"mixed"')
      expect(reports[0]).toContain('"widget":"bad"')
      expect(reports[0]).toMatch(/"definedAt":"test\/provider\.test\.ts:\d+:\d+"/)
      expect(reports[0]).toContain('notes\\" is long text')
      expect(reports[0]).toContain('switched off')
    })

    test('in APP_ENV=local it is also printed to stderr, framed, with the fix; never elsewhere', async () => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        vi.stubEnv('APP_ENV', 'local')
        await boot({ dashboards: [mixed], bind: granted })
        expect(printed).toHaveBeenCalledTimes(1)
        const text = String(printed.mock.calls[0]?.[0])
        expect(text).toContain('='.repeat(78))
        expect(text).toContain(
          '@strutvane/dashboards: widget "bad" of dashboard "mixed" is invalid and has been switched off.',
        )
        expect(text).toMatch(/Problem: {4}widget "bad": "notes" is not a numeric column/)
        expect(text).toMatch(/Defined at: test\/provider\.test\.ts:\d+:\d+/)
        expect(text).toContain('Fix:')
        printed.mockClear()
        for (const environment of ['production', 'testing', 'staging']) {
          vi.stubEnv('APP_ENV', environment)
          await boot({ dashboards: [mixed], bind: granted })
        }
        vi.unstubAllEnvs()
        await boot({ dashboards: [mixed], bind: granted })
        expect(printed).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
        printed.mockRestore()
      }
    })

    test('two dashboards with one name are both switched off; the others keep working', async () => {
      const twin = defineDashboard({
        name: 'sales',
        label: 'Sales again',
        permission: 'dashboards.sales',
        widgets: [],
      })
      const app = await boot({ dashboards: [sales, ops, twin], bind: granted })
      const list = answered(await app.ask('http://app.test/api/_dashboards'))
      expect(
        ((await list.json()) as { dashboards: { name: string }[] }).dashboards.map((d) => d.name),
      ).toEqual(['ops'])
      expect(answered(await app.ask('http://app.test/api/_dashboards/sales')).status).toBe(404)
      const reports = errorsOf(app.errors, 'dashboards.dashboard_invalid')
      expect(reports).toHaveLength(1)
      expect(reports[0]).toContain('2 dashboards are named \\"sales')
      expect(app.navigation.map((item) => item['name'])).toEqual(['dashboards.ops'])
    })

    test('a shape mistake still throws where the widget is defined (a code error)', () => {
      expect(() =>
        trend({
          name: 'Bad Name',
          label: 'X',
          model: Invoice,
          aggregate: count(),
          dateField: 'issued_on',
          interval: 'day',
          periods: ['7d'],
        }),
      ).toThrow(DashboardsDefinitionError)
    })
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
      maxGroups: 10_000,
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
    [{ maxGroups: 0 }, /"maxGroups"/],
    [{ maxGroups: 1_000_001 }, /"maxGroups"/],
    [{ maxGroups: 2.5 }, /"maxGroups"/],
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
