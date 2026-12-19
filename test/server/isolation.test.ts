/**
 * One bad widget never breaks the others, at the handler level (the provider's boot check is in
 * `test/provider.test.ts`). A handler can meet a bad widget lazily: built without the provider,
 * or before the schema was registered, or with a policy that fails for one model only.
 *
 * - A widget that doesn't fit its model (a definition error) answers exactly like a widget that
 *   doesn't exist (401 signed out, 404 signed in), is absent from the layout, and is logged once.
 * - A widget that can't be checked for another reason (its table isn't in the schema) is
 *   switched off the same way (404, never a 500 that would tell a real name from a typo), logged
 *   once per schema as `dashboards.widget_failed`.
 * - A widget whose model's policy throws is left out of the layout with a logged error, and its
 *   data answers a generic 500. The layout and every other widget still answer.
 * - Signed out, every URL answers the same 401, whatever exists.
 * - The layout fails as a whole only when the dashboard's own permission check fails (covered in
 *   `security.test.ts`: a PermissionProvider that throws answers 500, never "allowed").
 */
import type { Policy } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import {
  type Connection,
  Model,
  type ModelClass,
  registerSchema,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { count, defineDashboard, stat, sum, table } from '../../src/server/define.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import {
  clearTables,
  Invoice,
  NOW,
  OPEN_POLICY,
  openEngine,
  Post,
  permissions,
  seedInvoices,
  snapshot,
  TENANT_A,
  testPolicies,
  USER,
} from '../support/fixture.ts'
import { call } from '../support/http.ts'

function recordingLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = []
  const logger: Logger & { readonly lines: string[] } = {
    lines,
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string, fields?: Record<string, unknown>) => {
      lines.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

// A model whose table the registered schema doesn't know (yet): checking it fails, but not as a
// definition mistake (the schema may simply not be registered yet).
const ghostOptions = {} as const
const GhostModel: ModelClass<'invoices', typeof ghostOptions> = Model(
  'ghosts' as 'invoices',
  ghostOptions,
)
class Ghost extends GhostModel {}

const count_all = stat({ name: 'all', label: 'All', model: Invoice, aggregate: count() })
const invalid = stat({ name: 'bad', label: 'Bad', model: Invoice, aggregate: sum('status') })
const ghost = stat({ name: 'ghosts', label: 'Ghosts', model: Ghost, aggregate: count() })
const posts = table({ name: 'posts', label: 'P', model: Post, aggregate: count(), groupBy: 'name' })

const mixed = defineDashboard({
  name: 'mixed',
  label: 'Mixed',
  permission: 'dashboards.mixed',
  widgets: [invalid, ghost, posts, count_all],
})

const names = (body: Record<string, unknown>): string[] =>
  (body['widgets'] as { name: string }[]).map((w) => w.name)

describe('a bad widget in the handler', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [{ total: '1.00' }, { total: '2.00' }])
  })
  afterAll(async () => {
    registerSchema(snapshot)
    await connection.close()
  })

  test('an invalid widget answers like a missing one, is absent from the layout, and is logged once', async () => {
    const logger = recordingLogger()
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: OPEN_POLICY }),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (const actor of [USER, null]) {
      const ctx = { actor }
      const off = await call(handler, '/mixed/widgets/bad', ctx)
      const unknown = await call(handler, '/mixed/widgets/unknown', ctx)
      expect(off.status).toBe(actor === null ? 401 : 404)
      expect(off.body).toEqual(unknown.body)
    }
    for (let i = 0; i < 3; i++)
      expect(names((await call(handler, '/mixed')).body)).not.toContain('bad')
    const reports = logger.lines.filter((line) => line.startsWith('dashboards.widget_invalid'))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('"widget":"bad"')
    expect(reports[0]).toContain('isolation.test.ts:')
    // The log names the problem; the client never sees it.
    expect(reports[0]).toContain('status')
    expect((await call(handler, '/mixed/widgets/all')).body['value']).toBe(2)
  })

  test('a widget that cannot be checked is switched off like a missing one (404), logged once per schema', async () => {
    const logger = recordingLogger()
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: OPEN_POLICY, Ghost: OPEN_POLICY }),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (let i = 0; i < 3; i++) {
      const layout = await call(handler, '/mixed')
      expect(layout.status).toBe(200)
      expect(names(layout.body)).toEqual(['posts', 'all'])
      const failed = await call(handler, '/mixed/widgets/ghosts')
      const unknown = await call(handler, '/mixed/widgets/unknown')
      expect(failed.status).toBe(404)
      expect(failed.body).toEqual(unknown.body)
    }
    const logged = logger.lines.filter((line) => line.startsWith('dashboards.widget_failed'))
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('"widget":"ghosts"')
    expect(logged[0]).toContain('isolation.test.ts:')
    expect((await call(handler, '/mixed/widgets/all')).status).toBe(200)
  })

  test('signed out, every widget URL answers the same 401: existing, invalid, failed, unknown', async () => {
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: OPEN_POLICY, Ghost: OPEN_POLICY }),
      logger: recordingLogger(),
      now: () => NOW,
      rateLimit: false,
    })
    const paths = [
      '/mixed/widgets/all',
      '/mixed/widgets/bad',
      '/mixed/widgets/ghosts',
      '/mixed/widgets/unknown',
      '/nope/widgets/all',
      '/mixed',
      '/nope',
    ]
    const answers = await Promise.all(paths.map((path) => call(handler, path, { actor: null })))
    for (const answer of answers) {
      expect(answer.status).toBe(401)
      expect(answer.body).toEqual(answers[0]?.body)
    }
  })

  test('a policy that throws for one model hides only that model’s widgets', async () => {
    const logger = recordingLogger()
    const throwing = {
      viewAny: () => true,
      viewScope: () => {
        throw new Error('policy store down')
      },
    } as unknown as Policy<unknown>
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: throwing }),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (let i = 0; i < 3; i++) {
      const layout = await call(handler, '/mixed')
      expect(layout.status).toBe(200)
      expect(names(layout.body)).toEqual(['all'])
    }
    // An outage is logged once a minute per widget and error, not on every layout request (the
    // ghost widget, whose table isn't in the schema, is the other one left out).
    const logged = logger.lines.filter((line) => line.startsWith('dashboards.widget_failed'))
    expect(logged.filter((line) => line.includes('"widget":"posts"'))).toHaveLength(1)
    expect(logged.filter((line) => line.includes('"widget":"ghosts"'))).toHaveLength(1)
    expect((await call(handler, '/mixed/widgets/posts')).status).toBe(500)
    expect((await call(handler, '/mixed/widgets/all')).status).toBe(200)
    const failures = logger.lines.filter((line) => line.startsWith('dashboards.widget_failed'))
    expect(failures.some((line) => line.includes('"widget":"posts"'))).toBe(true)
    // Only the error's name is logged: a driver or policy message may quote values.
    expect(failures.join('\n')).not.toContain('policy store down')
  })

  test('registering the missing table heals a switched-off widget without a restart', async () => {
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: OPEN_POLICY, Ghost: OPEN_POLICY }),
      logger: recordingLogger(),
      now: () => NOW,
      rateLimit: false,
    })
    expect(names((await call(handler, '/mixed')).body)).not.toContain('ghosts')
    const invoices = snapshot.tables['invoices']
    if (invoices === undefined) throw new Error('fixture changed')
    registerSchema({
      ...snapshot,
      tables: { ...snapshot.tables, ghosts: { ...invoices, name: 'ghosts' } },
    })
    expect(names((await call(handler, '/mixed')).body)).toEqual(['ghosts', 'posts', 'all'])
  })

  test('a switched-off widget is not re-checked or re-logged until the schema changes, then once more', async () => {
    const logger = recordingLogger()
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, Post: OPEN_POLICY }),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    const invalidLines = (): string[] =>
      logger.lines.filter((line) => line.startsWith('dashboards.widget_invalid'))
    for (let i = 0; i < 3; i++) await call(handler, '/mixed/widgets/bad')
    expect(invalidLines()).toHaveLength(1)
    // The same schema registered again is a new schema: the widget is checked (and logged) again.
    registerSchema({ ...snapshot })
    for (let i = 0; i < 3; i++) await call(handler, '/mixed/widgets/bad')
    expect(invalidLines()).toHaveLength(2)
  })
})

describe('two dashboards with one name, in a handler built without the provider', () => {
  test('both are left out (list, layout, data) and logged; the others keep working', async () => {
    const connection = await openEngine('sqlite')
    try {
      const logger = recordingLogger()
      const twin = defineDashboard({
        name: 'mixed',
        label: 'Twin',
        permission: 'dashboards.twin',
        widgets: [count_all],
      })
      const other = defineDashboard({
        name: 'other',
        label: 'Other',
        permission: 'dashboards.other',
        widgets: [count_all],
      })
      const handler = createDashboardsHandler({
        dashboards: [mixed, twin, other],
        permissions: permissions(),
        policies: testPolicies({ Invoice: OPEN_POLICY }),
        logger,
        now: () => NOW,
        rateLimit: false,
      })
      const list = (await call(handler, '')).body['dashboards'] as { name: string }[]
      expect(list.map((d) => d.name)).toEqual(['other'])
      expect((await call(handler, '/mixed')).status).toBe(404)
      expect((await call(handler, '/mixed/widgets/all')).status).toBe(404)
      expect((await call(handler, '/other/widgets/all')).status).toBe(200)
      expect(logger.lines.filter((l) => l.startsWith('dashboards.dashboard_invalid'))).toHaveLength(
        1,
      )
    } finally {
      await connection.close()
    }
  })
})
