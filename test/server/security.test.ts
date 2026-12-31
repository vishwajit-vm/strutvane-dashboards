/**
 * Attack-style tests for the threat model in RFC.md: cross-tenant leakage, authorization bypass
 * through aggregates, injection through parameters and paths, and expensive-query DoS. Tenant
 * isolation runs on both engines (PostgreSQL via PGlite, and SQLite).
 */
import { type Connection, currentTenant, runWithTenant } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  count,
  defineDashboard,
  resolveWidget,
  stat,
  sum,
  table,
  type Widget,
} from '../../src/server/define.ts'
import { computeWidget } from '../../src/server/engine.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import {
  createLimiter,
  MAX_QUEUED_PER_ACTOR,
  MAX_RUNNING_PER_ACTOR,
} from '../../src/server/limiter.ts'
import { DashboardsProblem } from '../../src/server/problems.ts'
import {
  clearTables,
  ENGINES,
  Invoice,
  NOW,
  OPEN_POLICY,
  OTHER,
  openEngine,
  permissions,
  seedInvoices,
  TENANT_A,
  TENANT_B,
  testPolicies,
  USER,
} from '../support/fixture.ts'
import { call, issueCodes, makeHandler, sales } from '../support/http.ts'

function salesWidget(name: string): Widget {
  const widget = sales.widgets.find((w) => w.name === name)
  if (widget === undefined) throw new Error(`no widget ${name}`)
  return widget
}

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

  test('the cache key binds the actor attributes a filter refers to; the cache runs in the tenant scope', async () => {
    const store = new Map<string, unknown>()
    const tenants: (string | undefined)[] = []
    const cache = {
      get: async (key: string) => {
        tenants.push(currentTenant())
        return store.get(key)
      },
      put: async (key: string, value: unknown) => {
        tenants.push(currentTenant())
        store.set(key, value)
      },
    }
    const byRegion = { op: 'eq', field: 'status', value: { $actor: 'attrs.region' } } as const
    const handler = makeHandler({ filters: { invoice: byRegion } }, { cache })
    const paidDesk = { ...USER, attrs: { region: 'paid' } }
    const voidDesk = { ...USER, attrs: { region: 'void' } }
    const first = await call(handler, '/sales/widgets/invoices', {
      actor: paidDesk,
      tenantId: TENANT_A,
    })
    const second = await call(handler, '/sales/widgets/invoices', {
      actor: voidDesk,
      tenantId: TENANT_A,
    })
    expect(first.body['value']).toBe(1)
    expect(second.body['value']).toBe(0)
    expect(store.size).toBe(2)
    expect(new Set(tenants)).toEqual(new Set([TENANT_A]))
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
    const handler = makeHandler({ granted: ['invoice.viewAny'] })
    expect((await call(handler, '')).body['dashboards']).toEqual([])
    const known = await call(handler, '/sales')
    const unknown = await call(handler, '/does-not-exist')
    expect(known.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(known.body).toEqual(unknown.body)
    expect((await call(handler, '/sales/widgets/revenue')).status).toBe(404)
  })

  test('without viewAny on the model the widget is hidden from the layout and 404 for data', async () => {
    const handler = makeHandler({ granted: ['dashboards.sales'] })
    const layout = await call(handler, '/sales')
    expect(layout.status).toBe(200)
    expect(layout.body['widgets']).toEqual([])
    const data = await call(handler, '/sales/widgets/revenue')
    const missing = await call(handler, '/sales/widgets/nope')
    expect(data.status).toBe(404)
    expect(data.body).toEqual(missing.body)
    // The period is not even read: a hidden widget answers the same whatever the query says.
    expect((await call(handler, '/sales/widgets/revenue?period=bogus&x=1')).body).toEqual(
      missing.body,
    )
  })

  test('the viewAny row filter applies to aggregates (own invoices only)', async () => {
    const own = { field: 'owner_id', op: 'eq', value: { $actor: 'id' } } as const
    const handler = makeHandler({
      granted: ['dashboards.sales'],
      filters: { invoice: own },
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
      { granted: ['dashboards.sales'], filters: { invoice: own } },
      { cache },
    )
    const wide = makeHandler({}, { cache })
    expect((await call(narrow, '/sales/widgets/revenue', { actor: shared })).body['value']).toBe(10)
    expect((await call(wide, '/sales/widgets/revenue', { actor: shared })).body['value']).toBe(100)
  })

  test('a widget over a column the actor may not read is forbidden (no inference through sums)', async () => {
    const handler = makeHandler({ readable: ['status', 'issued_on'] })
    expect((await call(handler, '/sales/widgets/revenue')).status).toBe(404)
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
    // Logged, once a minute for the same failure (not once per request: an outage would flood).
    expect(errors).toEqual(['dashboards.widget_failed'])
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
    // Switched off: answered exactly like a widget that doesn't exist, revealing nothing.
    const missing = await call(handler, '/leaky/widgets/nope')
    for (const widget of ['tokens', 'notes', 'tenants', 'ids']) {
      const answer = await call(handler, `/leaky/widgets/${widget}`)
      expect(answer.status, widget).toBe(404)
      expect(answer.body, widget).toEqual(missing.body)
      expect(JSON.stringify(answer.body)).not.toContain('api_token')
    }
    expect((await call(handler, '/leaky')).body['widgets']).toEqual([])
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

  test('a table over more groups than maxGroups answers 422, never a truncated table', async () => {
    // A second status, so the table has two groups (soft-deleted again afterwards).
    const [extra] = await seedInvoices(TENANT_A, [{ total: '1.00', status: 'sent' }])
    try {
      const answer = await call(makeHandler({}, { maxGroups: 1 }), '/sales/widgets/by_status')
      expect(answer.status).toBe(422)
      expect(answer.body['code']).toBe('payload_too_large')
      expect(answer.body['detail']).toMatch(/too many groups/)
      expect(
        (await call(makeHandler({}, { maxGroups: 2 }), '/sales/widgets/by_status')).status,
      ).toBe(200)
    } finally {
      await runWithTenant(TENANT_A, async () => extra?.delete())
    }
  })

  test('a sum over more rows than maxRows is one SQL statement, not a row read', async () => {
    const answer = await call(makeHandler({}, { maxRows: 10 }), '/sales/widgets/revenue')
    expect(answer.status).toBe(200)
  })

  test('maxGroups outside the framework bounds fails at boot', () => {
    for (const maxGroups of [0, 1.5, 1_000_001, Number.NaN])
      expect(() => makeHandler({}, { maxGroups }), String(maxGroups)).toThrow(
        /maxGroups must be a whole number from 1 to 1000000/,
      )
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

  test('a slow request answers 503 at the time limit and its signal aborts', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 20 })
    let seen: AbortSignal | undefined
    const error = await limiter
      .within(undefined, (signal) => {
        seen = signal
        return new Promise((resolve) => setTimeout(resolve, 200))
      })
      .catch((e: unknown) => e)
    expect((error as DashboardsProblem).code).toBe('service_unavailable')
    expect(seen?.aborted).toBe(true)
  })

  test('a client that goes away aborts its request (503), queued or running', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 5000 })
    const client = new AbortController()
    const pending = limiter.within(client.signal, () => new Promise(() => undefined))
    client.abort()
    expect(((await pending.catch((e: unknown) => e)) as DashboardsProblem).code).toBe(
      'service_unavailable',
    )
    const gone = new AbortController()
    gone.abort()
    const refused = await limiter.within(gone.signal, async () => 'never').catch((e: unknown) => e)
    expect((refused as DashboardsProblem).code).toBe('service_unavailable')
  })

  test('a computation past its time frees its slot at once; the next one runs', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 30 })
    let abandoned: AbortSignal | undefined
    const stuck = limiter.compute({
      actorKey: 'a',
      work: (signal) => {
        abandoned = signal
        return new Promise(() => undefined)
      },
    })
    expect(((await stuck.catch((e: unknown) => e)) as DashboardsProblem).code).toBe(
      'service_unavailable',
    )
    expect(abandoned?.aborted).toBe(true)
    const started = Date.now()
    expect(await limiter.compute({ actorKey: 'b', work: async () => 'next' })).toBe('next')
    expect(Date.now() - started).toBeLessThan(25)
  })

  test('a queued computation gives up when its request aborts, and leaves the queue', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 60 })
    let finish: (() => void) | undefined
    const first = limiter.compute({
      actorKey: 'a',
      work: () =>
        new Promise<string>((resolve) => {
          finish = () => resolve('first')
        }),
    })
    const client = new AbortController()
    const queued = limiter.compute({ actorKey: 'b', signal: client.signal, work: async () => 'b' })
    client.abort()
    expect(((await queued.catch((e: unknown) => e)) as DashboardsProblem).code).toBe(
      'service_unavailable',
    )
    finish?.()
    await first.catch(() => undefined)
    // Nobody abandoned is still holding or waiting for the slot.
    expect(await limiter.compute({ actorKey: 'd', work: async () => 'd' })).toBe('d')
  })

  test('a dashboard page loading every widget at once gets every widget, twice in a row (dashboards#20)', async () => {
    const handler = makeHandler()
    const page = ['revenue', 'invoices', 'daily', 'by_status', 'revenue?period=7d']
    for (let load = 0; load < 2; load += 1) {
      const answers = await Promise.all(
        page.map((widget) => call(handler, `/sales/widgets/${widget}`)),
      )
      expect(
        answers.map((answer) => answer.status),
        `load ${load + 1}`,
      ).toEqual([200, 200, 200, 200, 200])
    }
  })

  test('one actor runs at most two computations at once; the rest wait their turn (dashboards#20)', async () => {
    // A dashboard page asks for every widget at once: five requests must all load, two at a time.
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 4, timeoutMs: 2000 })
    let running = 0
    let peak = 0
    const release: (() => void)[] = []
    const hold = (actorKey: string, i: number) =>
      limiter.compute({
        actorKey,
        work: async () => {
          running += 1
          peak = Math.max(peak, running)
          await new Promise<void>((resolve) => release.push(resolve))
          running -= 1
          return i
        },
      })
    const page = Array.from({ length: 5 }, (_, i) => hold('a', i))
    while (release.length < 2) await new Promise((resolve) => setTimeout(resolve, 1))
    // Another actor is not held up by a's queue.
    const other = hold('b', 99)
    while (release.length < 3) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(running).toBe(3)
    while (release.length > 0 || running > 0) {
      release.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(await Promise.all(page)).toEqual([0, 1, 2, 3, 4])
    expect(await other).toBe(99)
    expect(peak).toBe(3)
  })

  test('one actor still cannot queue without bound (429 past the per-actor queue)', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 4, timeoutMs: 2000 })
    const release: (() => void)[] = []
    const hold = () =>
      limiter.compute({
        actorKey: 'a',
        work: () => new Promise<void>((resolve) => release.push(resolve)),
      })
    const queued = Array.from({ length: MAX_RUNNING_PER_ACTOR + MAX_QUEUED_PER_ACTOR }, hold)
    const refused = await hold().catch((e: unknown) => e)
    expect((refused as DashboardsProblem).code).toBe('rate_limited')
    let settled = false
    const all = Promise.all(queued).then(() => {
      settled = true
    })
    while (!settled) {
      release.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await all
  })

  test('a computation waiting for its actor turn gives up when its request aborts', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 4, timeoutMs: 40 })
    const never = () => new Promise<void>(() => undefined)
    const busy = [
      limiter.compute({ actorKey: 'a', work: never }),
      limiter.compute({ actorKey: 'a', work: never }),
    ]
    const client = new AbortController()
    const aborted = limiter.compute({ actorKey: 'a', signal: client.signal, work: async () => 1 })
    client.abort()
    expect(((await aborted.catch((e: unknown) => e)) as DashboardsProblem).code).toBe(
      'service_unavailable',
    )
    for (const stuck of busy) await stuck.catch(() => undefined)
    // Every turn was handed back: the actor runs again.
    expect(await limiter.compute({ actorKey: 'a', work: async () => 'again' })).toBe('again')
  })

  test('identical requests share one computation', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 5000 })
    let runs = 0
    const work = async (): Promise<number> => {
      runs += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return 42
    }
    const results = await Promise.all([
      limiter.compute({ actorKey: 'a', key: 'k', work }),
      limiter.compute({ actorKey: 'a', key: 'k', work }),
      limiter.compute({ actorKey: 'a', key: 'k', work }),
    ])
    expect(results).toEqual([42, 42, 42])
    expect(runs).toBe(1)
    expect(await limiter.compute({ actorKey: 'a', key: 'k', work })).toBe(42)
    expect(runs).toBe(2)
  })

  test('concurrency is bounded: excess work queues, and beyond the queue it is refused', async () => {
    const limiter = createLimiter({ rateLimit: false, maxConcurrent: 1, timeoutMs: 5000 })
    let running = 0
    let peak = 0
    const release: (() => void)[] = []
    const job = (i: number) =>
      limiter.compute({
        actorKey: `actor-${i}`,
        work: async () => {
          running += 1
          peak = Math.max(peak, running)
          await new Promise<void>((resolve) => release.push(resolve))
          running -= 1
          return 'done'
        },
      })
    const jobs = Array.from({ length: 9 }, (_, i) => job(i))
    const refused = await job(99).catch((e: unknown) => e)
    expect((refused as DashboardsProblem).code).toBe('service_unavailable')
    while (release.length > 0 || running > 0) {
      release.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    expect(await Promise.all(jobs)).toHaveLength(9)
    expect(peak).toBe(1)
  })

  test('access checks count against the time budget: a hanging permission store answers 503', async () => {
    const hanging = {
      can: () => new Promise<never>(() => undefined),
      filterFor: () => new Promise<never>(() => undefined),
    }
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: hanging,
      policies: testPolicies({ Invoice: OPEN_POLICY }),
      timeoutMs: 20,
    })
    for (const path of ['', '/sales', '/sales/widgets/invoices'])
      expect((await call(handler, path)).status, path).toBe(503)
  })

  test('the engine starts no query once its signal has aborted', async () => {
    const stopped = new AbortController()
    stopped.abort(new DashboardsProblem('service_unavailable'))
    const error = await computeWidget('sales', resolveWidget(salesWidget('invoices')), undefined, {
      actor: USER,
      filter: { op: 'true' },
      maxRows: 10,
      now: NOW,
      signal: stopped.signal,
    }).catch((e: unknown) => e)
    expect((error as DashboardsProblem).code).toBe('service_unavailable')
  })

  test('the list and layout endpoints are rate-limited too (route middleware never runs)', async () => {
    const handler = makeHandler({}, { rateLimit: 2 })
    expect((await call(handler, '')).status).toBe(200)
    expect((await call(handler, '/sales')).status).toBe(200)
    expect((await call(handler, '')).status).toBe(429)
    expect((await call(handler, '/nope')).status).toBe(429)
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
