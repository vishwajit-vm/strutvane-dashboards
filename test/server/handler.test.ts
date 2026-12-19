/**
 * The HTTP endpoints: listing, layout, widget data, parameters, errors, caching and limits.
 * Attack-style tests (tenancy, authorization bypass, injection, DoS) are in `security.test.ts`.
 */
import type { Policy } from '@strutvane/framework'
import {
  type Connection,
  registerSchema,
  TenantScopeMissingError,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { count, defineDashboard, stat, sum } from '../../src/server/define.ts'
import { createDashboardsHandler, createLogThrottle } from '../../src/server/handler.ts'
import { DASHBOARDS_PROBLEM_CODES } from '../../src/server/problems.ts'
import { formatMessage } from '../../src/shared/messages.ts'
import {
  clearTables,
  Invoice,
  NOW,
  OPEN_POLICY,
  OTHER,
  openEngine,
  permissions,
  seedInvoices,
  snapshot,
  TENANT_A,
  testPolicies,
} from '../support/fixture.ts'
import { call, issueCodes, makeHandler, sales } from '../support/http.ts'

let connection: Connection
beforeAll(async () => {
  connection = await openEngine('sqlite')
  await clearTables(connection)
  await seedInvoices(TENANT_A, [
    { total: '10.00', issued_on: '2026-11-18', status: 'paid' },
    { total: '15.00', issued_on: '2026-11-01', status: 'sent' },
    { total: '40.00', issued_on: '2026-10-01', status: 'paid' },
  ])
})
afterAll(async () => {
  await connection.close()
})

describe('listing and layout', () => {
  test('the list holds only dashboards the actor may open, ordered', async () => {
    const answer = await call(makeHandler(), '')
    expect(answer.status).toBe(200)
    expect(answer.headers.get('cache-control')).toBe('private, no-store')
    expect(answer.headers.get('content-type')).toContain('application/json')
    const names = (answer.body['dashboards'] as { name: string }[]).map((d) => d.name)
    expect(names).toEqual(['ops', 'sales'])
    const onlySales = await call(makeHandler({ granted: ['dashboards.sales'] }), '/')
    expect(onlySales.body['dashboards']).toEqual([
      { name: 'sales', label: 'Sales', description: null, icon: 'layout-dashboard', order: 100 },
    ])
  })

  test('the layout lists every visible widget with its data URL and periods', async () => {
    const answer = await call(makeHandler(), '/sales')
    expect(answer.status).toBe(200)
    const widgets = answer.body['widgets'] as Record<string, unknown>[]
    expect(widgets.map((w) => w['name'])).toEqual(['revenue', 'invoices', 'daily', 'by_status'])
    expect(widgets[0]).toEqual({
      name: 'revenue',
      kind: 'stat',
      display: 'stat',
      label: 'Revenue',
      description: null,
      span: 3,
      fn: 'sum',
      periods: ['30d', '7d'],
      interval: null,
      format: 'currency',
      href: '/api/_dashboards/sales/widgets/revenue',
    })
    expect(widgets[2]).toMatchObject({ kind: 'trend', display: 'line', interval: 'day', span: 6 })
    expect(widgets[3]).toMatchObject({ kind: 'table', display: 'table' })
    expect(answer.body['version']).toBe(1)
  })
})

describe('widget data', () => {
  test('the default period is the first declared one; another may be chosen', async () => {
    const handler = makeHandler()
    const first = await call(handler, '/sales/widgets/revenue')
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ kind: 'stat', period: '30d', value: 25, previous: 40 })
    const week = await call(handler, '/sales/widgets/revenue?period=7d')
    expect(week.body).toMatchObject({ period: '7d', value: 10 })
  })

  test('trend and table answer their shapes', async () => {
    const handler = makeHandler()
    const daily = await call(handler, '/sales/widgets/daily')
    expect(daily.body).toMatchObject({ kind: 'trend', interval: 'day' })
    expect((daily.body['points'] as unknown[]).length).toBe(7)
    const table = await call(handler, '/sales/widgets/by_status')
    expect(table.body['rows']).toEqual([
      { key: 'paid', value: 2 },
      { key: 'sent', value: 1 },
    ])
  })

  test('a widget without periods takes no period parameter', async () => {
    const answer = await call(makeHandler(), '/sales/widgets/invoices?period=30d')
    expect(answer.status).toBe(422)
    expect(issueCodes(answer)).toEqual(['unknown_parameter'])
  })

  test('a period that is not declared is a 422 naming the allowed ones', async () => {
    const answer = await call(makeHandler(), '/sales/widgets/revenue?period=90d')
    expect(answer.status).toBe(422)
    expect(answer.headers.get('content-type')).toBe('application/problem+json')
    expect(answer.body).toMatchObject({ code: 'validation_failed', status: 422 })
    expect(answer.body['issues']).toEqual([
      {
        path: ['period'],
        field: 'period',
        code: 'period_not_allowed',
        params: { allowed: '30d, 7d' },
        message: 'period must be one of: 30d, 7d.',
      },
    ])
    expect(answer.body['fieldErrors']).toEqual({ period: ['period must be one of: 30d, 7d.'] })
  })

  test('unknown paths are 404; non-GET methods are 405 with Allow', async () => {
    const handler = makeHandler()
    for (const path of [
      '/nope',
      '/sales/widgets/nope',
      '/sales/other/revenue',
      '/sales/widgets/revenue/x',
    ])
      expect((await call(handler, path)).status, path).toBe(404)
    const post = await call(handler, '/sales', {}, 'POST')
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET')
  })

  test('matches only the base path and below', () => {
    const handler = makeHandler()
    expect(handler.matches(new Request('http://x/api/_dashboards'))).toBe(true)
    expect(handler.matches(new Request('http://x/api/_dashboards/sales'))).toBe(true)
    expect(handler.matches(new Request('http://x/api/_dashboardsX'))).toBe(false)
    expect(handler.matches(new Request('http://x/api/users'))).toBe(false)
  })

  test('messages can be translated', async () => {
    const handler = makeHandler(
      {},
      { messages: { 'dashboards.issue.period_not_allowed': 'Zeitraum: {allowed}' } },
    )
    const answer = await call(handler, '/sales/widgets/revenue?period=1y')
    expect((answer.body['issues'] as { message: string }[])[0]?.message).toBe('Zeitraum: 30d, 7d')
    expect(formatMessage('dashboards.issue.period_not_allowed')).toBe(
      'period must be one of: {allowed}.',
    )
    expect(formatMessage('no.such.key')).toBe('no.such.key')
  })

  test('every problem code has a catalog message', () => {
    for (const code of DASHBOARDS_PROBLEM_CODES)
      expect(formatMessage(`dashboards.problem.${code}`)).not.toBe(`dashboards.problem.${code}`)
  })
})

describe('cache', () => {
  function memoryCache() {
    const store = new Map<string, unknown>()
    return {
      store,
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: unknown, _ttl?: number) => {
        store.set(key, value)
      }),
    }
  }

  test('a result is cached per actor and served from the cache', async () => {
    const cache = memoryCache()
    const handler = makeHandler({}, { cache, cacheTtl: 30 })
    const first = await call(handler, '/sales/widgets/revenue')
    expect(cache.put).toHaveBeenCalledTimes(1)
    expect(cache.put.mock.calls[0]?.[2]).toBe(30)
    const key = [...cache.store.keys()][0] ?? ''
    expect(key).toMatch(/^dashboards:v1:g2:[0-9a-f]{64}$/)
    // Poison the entry: a cached answer is what comes back next time.
    cache.store.set(key, JSON.stringify({ ...first.body, value: 999 }))
    expect((await call(handler, '/sales/widgets/revenue')).body['value']).toBe(999)
    // Another actor gets its own entry.
    const other = await call(handler, '/sales/widgets/revenue', { actor: OTHER })
    expect(other.body['value']).toBe(25)
    expect(cache.store.size).toBe(2)
  })

  test('a widget redefined under the same name, or a schema change, never gets the old entry', async () => {
    // Two deployments sharing one cache store: the same dashboard and widget name, defined
    // differently. Each must compute its own result.
    const cache = memoryCache()
    const deploy = (widget: ReturnType<typeof stat>) =>
      createDashboardsHandler({
        dashboards: [
          defineDashboard({
            name: 'sales',
            label: 'Sales',
            permission: 'dashboards.sales',
            widgets: [widget],
          }),
        ],
        permissions: permissions(),
        policies: testPolicies({ Invoice: OPEN_POLICY }),
        cache,
        now: () => NOW,
        rateLimit: false,
      })
    const before = deploy(
      stat({ name: 'kpi', label: 'K', model: Invoice, aggregate: sum('total') }),
    )
    const after = deploy(stat({ name: 'kpi', label: 'K', model: Invoice, aggregate: count() }))
    expect((await call(before, '/sales/widgets/kpi')).body['value']).toBe(65)
    const counted = await call(after, '/sales/widgets/kpi')
    expect(counted.body['fn']).toBe('count')
    expect(counted.body['value']).toBe(3)
    expect(cache.store.size).toBe(2)
    // The same definition again shares its entry (the key is stable across handlers).
    const again = deploy(stat({ name: 'kpi', label: 'K', model: Invoice, aggregate: sum('total') }))
    await call(again, '/sales/widgets/kpi')
    expect(cache.store.size).toBe(2)
    // A schema change (a migration added a column) is a new key too.
    const invoices = snapshot.tables['invoices']
    if (invoices === undefined) throw new Error('fixture changed')
    try {
      registerSchema({
        ...snapshot,
        tables: {
          ...snapshot.tables,
          invoices: {
            ...invoices,
            columns: [...invoices.columns, { name: 'region', kind: 'string', nullable: true }],
          },
        },
      })
      await call(again, '/sales/widgets/kpi')
      expect(cache.store.size).toBe(3)
    } finally {
      registerSchema(snapshot)
    }
  })

  test('a broken or foreign cache entry is ignored, and a failing cache never breaks the widget', async () => {
    const cache = memoryCache()
    const handler = makeHandler({}, { cache })
    await call(handler, '/sales/widgets/revenue')
    const key = [...cache.store.keys()][0] ?? ''
    cache.store.set(key, '{not json')
    expect((await call(handler, '/sales/widgets/revenue')).body['value']).toBe(25)
    cache.store.set(key, JSON.stringify({ version: 0, value: 1 }))
    expect((await call(handler, '/sales/widgets/revenue')).body['value']).toBe(25)
    const warnings: string[] = []
    const failing = {
      get: async () => {
        throw new Error('down')
      },
      put: async () => {
        throw new Error('down')
      },
    }
    const logger = quietLogger(warnings)
    const answer = await call(makeHandler({}, { cache: failing, logger }), '/sales/widgets/revenue')
    expect(answer.status).toBe(200)
    expect(warnings).toEqual(['dashboards.cache_read_failed', 'dashboards.cache_write_failed'])
  })

  test('cacheTtl 0 turns caching off', async () => {
    const cache = memoryCache()
    await call(makeHandler({}, { cache, cacheTtl: 0 }), '/sales/widgets/revenue')
    expect(cache.get).not.toHaveBeenCalled()
  })
})

describe('failures', () => {
  test('a widget whose column is unusable is switched off: 404 like a missing widget, logged once', async () => {
    const errors: string[] = []
    const broken = defineDashboard({
      name: 'broken',
      label: 'Broken',
      permission: 'dashboards.broken',
      widgets: [
        // `notes` is free text: not numeric.
        stat({ name: 'bad', label: 'Bad', model: Invoice, aggregate: sum('notes') }),
      ],
    })
    const handler = createDashboardsHandler({
      dashboards: [broken],
      permissions: permissions(),
      logger: quietLogger([], errors),
    })
    const answer = await call(handler, '/broken/widgets/bad')
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual((await call(handler, '/broken/widgets/missing')).body)
    expect((await call(handler, '/broken')).body['widgets']).toEqual([])
    expect(errors).toEqual(['dashboards.widget_invalid'])
  })

  test('repeated refusals and failures are logged once a minute per key, then with the count left out', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      const warnings: { message: string; fields: Record<string, unknown> }[] = []
      const errors: { message: string; fields: Record<string, unknown> }[] = []
      const logger = fieldLogger(warnings, errors)
      const tenantless = createDashboardsHandler({
        dashboards: [sales],
        permissions: permissions(),
        policies: testPolicies({ Invoice: OPEN_POLICY }),
        logger,
        rateLimit: false,
      })
      const noTenant = { tenantId: undefined }
      // A tenant table without a tenant: 403 on every request, one warning a minute per
      // dashboard, widget and actor, naming them.
      for (let i = 0; i < 5; i++)
        expect((await call(tenantless, '/sales/widgets/invoices', noTenant)).status).toBe(403)
      expect(warnings).toEqual([
        {
          message: 'dashboards.tenancy_refused',
          fields: {
            dashboard: 'sales',
            widget: 'invoices',
            error: 'TenantRequiredError',
            actor: 'user:7',
          },
        },
      ])
      // Another actor and another widget are other keys.
      await call(tenantless, '/sales/widgets/invoices', { ...noTenant, actor: OTHER })
      await call(tenantless, '/sales/widgets/revenue', noTenant)
      expect(warnings.map((w) => [w.fields['actor'], w.fields['widget']])).toEqual([
        ['user:7', 'invoices'],
        ['user:8', 'invoices'],
        ['user:7', 'revenue'],
      ])
      // A broken PermissionProvider: 500 on every request, one error line a minute.
      const broken = createDashboardsHandler({
        dashboards: [sales],
        permissions: permissions({ broken: true }),
        logger,
        rateLimit: false,
      })
      for (let i = 0; i < 5; i++) expect((await call(broken, '/sales')).status).toBe(500)
      expect(errors.map((e) => e.message)).toEqual(['dashboards.widget_failed'])
      vi.advanceTimersByTime(61_000)
      await call(tenantless, '/sales/widgets/invoices', noTenant)
      await call(broken, '/sales')
      // The next line counts what was left out.
      expect(warnings.at(-1)?.fields['suppressed']).toBe(4)
      expect(errors.at(-1)?.fields['suppressed']).toBe(4)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a scoping bug (TenantScopeMissingError) is logged every time, never throttled', async () => {
    const warnings: { message: string; fields: Record<string, unknown> }[] = []
    const scopeBug = {
      viewAny: () => true,
      viewScope: () => {
        throw new TenantScopeMissingError('invoices', 'test: a join without the tenant condition')
      },
    } as unknown as Policy<unknown>
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: permissions(),
      policies: testPolicies({ Invoice: scopeBug }),
      logger: fieldLogger(warnings, []),
      rateLimit: false,
    })
    for (let i = 0; i < 3; i++)
      expect((await call(handler, '/sales/widgets/invoices')).status).toBe(403)
    expect(warnings).toHaveLength(3)
    expect(warnings[0]?.fields).toMatchObject({
      dashboard: 'sales',
      widget: 'invoices',
      error: 'TenantScopeMissingError',
    })
  })

  test('the throttle uses a monotonic clock, and a clock that goes back logs at once', () => {
    let now = 1_000_000
    const quiet = createLogThrottle(() => now)
    expect(quiet('k')).toBe(0)
    now += 10
    expect(quiet('k')).toBeUndefined()
    now -= 5_000
    expect(quiet('k')).toBe(1)
    // Keys are independent, and the default clock is performance.now().
    expect(quiet('other')).toBe(0)
    const real = createLogThrottle()
    expect(real('k')).toBe(0)
    expect(real('k')).toBeUndefined()
  })

  test('the clock defaults to now', async () => {
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY }),
    })
    const answer = await call(handler, '/sales/widgets/invoices')
    expect(Date.parse(String(answer.body['computedAt']))).toBeGreaterThan(NOW.getTime())
  })
})

function quietLogger(warnings: string[], errors: string[] = []) {
  const logger = {
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message)
    },
    error: (message: string) => {
      errors.push(message)
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

function fieldLogger(
  warnings: { message: string; fields: Record<string, unknown> }[],
  errors: { message: string; fields: Record<string, unknown> }[],
) {
  const logger = {
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields?: Record<string, unknown>) => {
      warnings.push({ message, fields: fields ?? {} })
    },
    error: (message: string, fields?: Record<string, unknown>) => {
      errors.push({ message, fields: fields ?? {} })
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}
