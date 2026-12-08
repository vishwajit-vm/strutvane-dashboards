/**
 * Attack-style tests for the threat model in RFC.md: cross-tenant leakage, authorization bypass
 * through aggregates, injection through parameters and paths, and expensive-query DoS. Tenant
 * isolation runs on both engines (PostgreSQL via PGlite, and SQLite).
 */
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { count, defineDashboard, stat, sum, table } from '../../src/server/define.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import { createLimiter } from '../../src/server/limiter.ts'
import { DashboardsProblem } from '../../src/server/problems.ts'
import {
  clearTables,
  ENGINES,
  Invoice,
  NOW,
  OTHER,
  openEngine,
  permissions,
  seedInvoices,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { call, issueCodes, makeHandler } from '../support/http.ts'

describe.each(ENGINES)('tenant isolation on %s', (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    await clearTables(connection)
    await seedInvoices(TENANT_A, [{ total: '10.00', issued_on: '2026-11-18', status: 'paid' }])
    await seedInvoices(TENANT_B, [
      { total: '500.00', issued_on: '2026-11-18', status: 'void' },
      { total: '700.00', issued_on: '2026-11-17', status: 'void' },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('every widget kind counts only the active tenant', async () => {
    const handler = makeHandler()
    const a = await call(handler, '/sales/widgets/revenue', { tenantId: TENANT_A })
    const b = await call(handler, '/sales/widgets/revenue', { tenantId: TENANT_B })
    expect(a.body['value']).toBe(10)
    expect(b.body['value']).toBe(1200)
    const tableA = await call(handler, '/sales/widgets/by_status', { tenantId: TENANT_A })
    expect(tableA.body['rows']).toEqual([{ key: 'paid', value: 1 }])
    const trendA = await call(handler, '/sales/widgets/daily', { tenantId: TENANT_A })
    expect((trendA.body['points'] as { value: number }[]).map((p) => p.value)).toEqual([
      0, 0, 0, 0, 0, 0, 1,
    ])
  })

  test('the same actor in two tenants never shares a cache entry', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    }
    const handler = makeHandler({}, { cache })
    expect(
      (await call(handler, '/sales/widgets/revenue', { tenantId: TENANT_A })).body['value'],
    ).toBe(10)
    expect(
      (await call(handler, '/sales/widgets/revenue', { tenantId: TENANT_B })).body['value'],
    ).toBe(1200)
    expect(store.size).toBe(2)
  })

  test('no tenant on a tenant-scoped model fails closed (403), never all tenants', async () => {
    const answer = await call(makeHandler(), '/sales/widgets/revenue', { tenantId: undefined })
    expect(answer.status).toBe(403)
    const counted = await call(makeHandler(), '/sales/widgets/invoices', { tenantId: undefined })
    expect(counted.status).toBe(403)
  })

  test('a malformed tenant id is refused before any SQL', async () => {
    const answer = await call(makeHandler(), '/sales/widgets/revenue', { tenantId: "x' OR 1=1 --" })
    expect([403, 500]).toContain(answer.status)
    expect(answer.body['value']).toBeUndefined()
  })
})

describe('authorization', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [
      { total: '10.00', issued_on: '2026-11-18', owner_id: 7, status: 'paid' },
      { total: '90.00', issued_on: '2026-11-18', owner_id: 8, status: 'sent' },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('no actor: 401 on every endpoint, before any permission check', async () => {
    const perms = permissions()
    const handler = createDashboardsHandler({
      dashboards: [],
      permissions: perms,
    })
    for (const path of ['', '/sales', '/sales/widgets/revenue'])
      expect((await call(handler, path, { actor: null })).status, path).toBe(401)
    expect(perms.calls).toEqual([])
    expect((await call(makeHandler(), '/sales/widgets/revenue', { actor: null })).status).toBe(401)
  })

  test('without the dashboard permission it does not exist: absent, 404, no enumeration', async () => {
    const handler = makeHandler({ granted: ['invoices.viewAny'] })
    expect((await call(handler, '')).body['dashboards']).toEqual([])
    const known = await call(handler, '/sales')
    const unknown = await call(handler, '/does-not-exist')
    expect(known.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(known.body).toEqual(unknown.body)
    expect((await call(handler, '/sales/widgets/revenue')).status).toBe(404)
  })

  test('without viewAny on the model the widget is hidden from the layout and 403 for data', async () => {
    const handler = makeHandler({ granted: ['dashboards.sales'] })
    const layout = await call(handler, '/sales')
    expect(layout.status).toBe(200)
    expect(layout.body['widgets']).toEqual([])
    const data = await call(handler, '/sales/widgets/revenue')
    expect(data.status).toBe(403)
    expect(data.body['code']).toBe('forbidden')
  })

  test('the viewAny row filter applies to aggregates (own invoices only)', async () => {
    const own = { field: 'owner_id', op: 'eq', value: { $actor: 'id' } } as const
    const handler = makeHandler({
      granted: ['dashboards.sales'],
      filters: { invoices: own },
    })
    const mine = await call(handler, '/sales/widgets/revenue', { actor: USER })
    const theirs = await call(handler, '/sales/widgets/revenue', { actor: OTHER })
    expect(mine.body['value']).toBe(10)
    expect(theirs.body['value']).toBe(90)
  })

  test("the row filter is part of the cache key: one actor never sees another actor's numbers", async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    }
    const shared = { id: 'svc', type: 'service', roles: [], attrs: {} } as const
    const own = { field: 'owner_id', op: 'eq', value: 7 } as const
    const narrow = makeHandler(
      { granted: ['dashboards.sales'], filters: { invoices: own } },
      { cache },
    )
    const wide = makeHandler({}, { cache })
    expect((await call(narrow, '/sales/widgets/revenue', { actor: shared })).body['value']).toBe(10)
    expect((await call(wide, '/sales/widgets/revenue', { actor: shared })).body['value']).toBe(100)
  })

  test('a widget over a column the actor may not read is forbidden (no inference through sums)', async () => {
    const handler = makeHandler({ readable: ['status', 'issued_on'] })
    expect((await call(handler, '/sales/widgets/revenue')).status).toBe(403)
    expect((await call(handler, '/sales/widgets/by_status')).status).toBe(200)
    const layout = await call(handler, '/sales')
    expect((layout.body['widgets'] as { name: string }[]).map((w) => w.name)).toEqual([
      'invoices',
      'daily',
      'by_status',
    ])
  })

  test('a PermissionProvider that throws answers 500, never allowed', async () => {
    const errors: string[] = []
    const logger = {
      child: () => logger,
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message: string) => {
        errors.push(message)
      },
      fatal: () => undefined,
      isLevelEnabled: () => true,
      flush: async () => undefined,
    }
    const handler = makeHandler({ broken: true }, { logger })
    for (const path of ['', '/sales', '/sales/widgets/revenue'])
      expect((await call(handler, path)).status, path).toBe(500)
    expect(errors.length).toBe(3)
  })

  test('hidden and secret columns can never be aggregated, even when declared', async () => {
    const leaky = defineDashboard({
      name: 'leaky',
      label: 'Leaky',
      permission: 'dashboards.leaky',
      widgets: [
        table({
          name: 'tokens',
          label: 'T',
          model: Invoice,
          aggregate: count(),
          groupBy: 'api_token',
        }),
        table({
          name: 'notes',
          label: 'N',
          model: Invoice,
          aggregate: count(),
          groupBy: 'internal_note',
        }),
        table({
          name: 'tenants',
          label: 'X',
          model: Invoice,
          aggregate: count(),
          groupBy: 'tenant_id',
        }),
        stat({ name: 'ids', label: 'I', model: Invoice, aggregate: sum('id') }),
      ],
    })
    const handler = createDashboardsHandler({ dashboards: [leaky], permissions: permissions() })
    for (const widget of ['tokens', 'notes', 'tenants', 'ids']) {
      const answer = await call(handler, `/leaky/widgets/${widget}`)
      expect(answer.status, widget).toBe(500)
      expect(JSON.stringify(answer.body)).not.toContain('api_token')
    }
  })
})

describe('injection through parameters and paths', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [{ total: '10.00', issued_on: '2026-11-18' }])
  })
  afterAll(async () => {
    await connection.close()
  })

  test.each([
    "30d' OR 1=1 --",
    '30d; DROP TABLE invoices',
    '-30d',
    '30',
    '0d',
    '9999y',
    '30D',
    ' 30d',
    '',
  ])('period %j is refused with 422', async (value) => {
    const answer = await call(
      makeHandler(),
      `/sales/widgets/revenue?period=${encodeURIComponent(value)}`,
    )
    expect(answer.status).toBe(422)
    expect(issueCodes(answer)).toEqual(['period_not_allowed'])
  })

  test('client-chosen columns, filters and functions are not parameters', async () => {
    const answer = await call(
      makeHandler(),
      '/sales/widgets/revenue?field=api_token&fn=max&filter[status]=paid&groupBy=tenant_id',
    )
    expect(answer.status).toBe(422)
    expect(issueCodes(answer)).toEqual([
      'unknown_parameter',
      'unknown_parameter',
      'unknown_parameter',
      'unknown_parameter',
    ])
  })

  test('a repeated period is refused; issues are capped and long names truncated', async () => {
    const twice = await call(makeHandler(), '/sales/widgets/revenue?period=7d&period=30d')
    expect(issueCodes(twice)).toEqual(['repeated_parameter'])
    const many = Array.from({ length: 50 }, (_, i) => `p${i}=1`).join('&')
    const flood = await call(makeHandler(), `/sales/widgets/revenue?${many}`)
    expect(issueCodes(flood)).toHaveLength(10)
    const long = await call(makeHandler(), `/sales?${'x'.repeat(5000)}=1`)
    expect(JSON.stringify(long.body).length).toBeLessThan(2000)
  })

  test('the list and layout endpoints take no parameters', async () => {
    expect((await call(makeHandler(), '?debug=1')).status).toBe(422)
    expect((await call(makeHandler(), '/sales?period=7d')).status).toBe(422)
  })

  test.each([
    '/SALES',
    '/sales%2Fwidgets%2Frevenue',
    '/..%2Fsales',
    '/sales/widgets/REVENUE',
    '/sales/widgets/revenue%00',
    "/sales/widgets/revenue'--",
    '/sales/widgets/__proto__',
    '/constructor',
  ])('path %s is 404', async (path) => {
    expect((await call(makeHandler(), path)).status).toBe(404)
  })
})

describe('expensive queries (DoS)', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(
      TENANT_A,
      Array.from({ length: 30 }, () => ({
        total: '1.00',
        issued_on: '2026-11-18',
        status: 'paid' as const,
      })),
    )
  })
  afterAll(async () => {
    await connection.close()
  })

  test('a widget over more rows than maxRows answers 422, without reading them all', async () => {
    const answer = await call(makeHandler({}, { maxRows: 10 }), '/sales/widgets/revenue')
    expect(answer.status).toBe(422)
    expect(answer.body['code']).toBe('payload_too_large')
  })

  test('the per-actor rate limit answers 429 with Retry-After; other actors are unaffected', async () => {
    const handler = makeHandler({}, { rateLimit: 3 })
    for (let i = 0; i < 3; i += 1)
      expect((await call(handler, '/sales/widgets/invoices')).status).toBe(200)
    const limited = await call(handler, '/sales/widgets/invoices')
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await call(handler, '/sales/widgets/invoices', { actor: OTHER })).status).toBe(200)
  })

  test('a slow computation answers 503 after the timeout', async () => {
    const slow = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 20 })
    const error = await slow
      .run(() => new Promise((resolve) => setTimeout(resolve, 200)))
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DashboardsProblem)
    expect((error as DashboardsProblem).code).toBe('service_unavailable')
  })

  test('concurrency is bounded: excess work queues, and beyond the queue it is refused', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 5000 })
    let running = 0
    let peak = 0
    const release: (() => void)[] = []
    const job = () =>
      limiter.run(async () => {
        running += 1
        peak = Math.max(peak, running)
        await new Promise<void>((resolve) => release.push(resolve))
        running -= 1
        return 'done'
      })
    const jobs = Array.from({ length: 9 }, job)
    const refused = await job().catch((e: unknown) => e)
    expect((refused as DashboardsProblem).code).toBe('service_unavailable')
    while (release.length > 0 || running > 0) {
      release.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(await Promise.all(jobs)).toHaveLength(9)
    expect(peak).toBe(1)
  })

  test('the rate limiter forgets old windows and caps the actors it tracks', () => {
    let now = NOW.getTime()
    const limiter = createLimiter({
      rateLimit: 1,
      maxConcurrent: 1,
      timeoutMs: 1000,
      now: () => now,
    })
    limiter.hit('a')
    expect(() => limiter.hit('a')).toThrow(DashboardsProblem)
    now += 60_000
    expect(() => limiter.hit('a')).not.toThrow()
    for (let i = 0; i < 10_001; i += 1) limiter.hit(`actor-${i}`)
    // The oldest entry ('a') was dropped to keep memory bounded: it starts a fresh window.
    expect(() => limiter.hit('a')).not.toThrow()
  })
})
