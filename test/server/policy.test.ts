/**
 * Widget access through the app's class policies, on real engines: the same authority the CRUD
 * API uses (viewAny, list scope, readable fields, per-row view), ANDed with the PermissionProvider.
 */
import type { Policy } from '@strutvane/framework'
import type { Actor, Decision, QueryFilter } from '@strutvane/framework/contracts'
import { type Connection, Model } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  count,
  DashboardsDefinitionError,
  defineDashboard,
  permissionNameOf,
  stat,
} from '../../src/server/define.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import { ADMIN_ONLY_POLICY } from '../../src/server/policy.ts'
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
  type TestPermissions,
  testPolicies,
  USER,
} from '../support/fixture.ts'
import { call, makeHandler, ops, sales } from '../support/http.ts'

const ADMIN: Actor = { id: '1', type: 'user', roles: ['admin'], attrs: {} }

/** Only the actor's own invoices (owner_id = actor id), as a CRUD policy would scope a list. */
class OwnInvoicesPolicy implements Policy<unknown> {
  viewAny(): boolean {
    return true
  }
  viewScope(user: Actor | null): readonly { column: string; equals: number }[] {
    return [{ column: 'owner_id', equals: Number(user?.id) }]
  }
}

function handlerWith(policy: Policy<unknown> | undefined, perms: TestPermissions = {}) {
  return makeHandler(perms, {
    policies: testPolicies(policy === undefined ? {} : { Invoice: policy }),
  })
}

const answerValue = async (
  handler: ReturnType<typeof makeHandler>,
  path: string,
  actor: Actor = USER,
): Promise<unknown> => (await call(handler, path, { actor })).body['value']

describe.each(ENGINES)('class policies on %s', (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    await clearTables(connection)
    await seedInvoices(TENANT_A, [
      { total: '10.00', issued_on: '2026-11-18', owner_id: 7, status: 'paid' },
      { total: '20.00', issued_on: '2026-11-17', owner_id: 7, status: 'sent' },
      { total: '900.00', issued_on: '2026-11-18', owner_id: 8, status: 'paid' },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test("the policy's list scope limits every aggregate to the rows the actor could list", async () => {
    const handler = handlerWith(new OwnInvoicesPolicy())
    expect(await answerValue(handler, '/sales/widgets/invoices')).toBe(2)
    expect(await answerValue(handler, '/sales/widgets/revenue')).toBe(30)
    expect(await answerValue(handler, '/sales/widgets/invoices', OTHER)).toBe(1)
    const daily = await call(handler, '/sales/widgets/daily')
    const points = daily.body['points'] as { value: number }[]
    expect(points.reduce((sum, p) => sum + p.value, 0)).toBe(2)
    const byStatus = await call(handler, '/sales/widgets/by_status')
    expect(byStatus.body['rows']).toEqual([
      { key: 'paid', value: 1 },
      { key: 'sent', value: 1 },
    ])
  })

  test('an `anyOf` scope ORs, a null constraint matches NULL, and an empty `anyOf` is no row', async () => {
    const anyOf = handlerWith({
      viewAny: () => true,
      viewScope: () => [
        {
          anyOf: [
            { column: 'status', equals: 'sent' },
            { column: 'customer_id', equals: null },
          ],
        },
      ],
    })
    expect(await answerValue(anyOf, '/sales/widgets/invoices')).toBe(3)
    const none = handlerWith({ viewAny: () => true, viewScope: () => [{ anyOf: [] }] })
    expect(await answerValue(none, '/sales/widgets/invoices')).toBe(0)
    const nothing = handlerWith({ viewAny: () => true, viewScope: () => false })
    expect(await answerValue(nothing, '/sales/widgets/invoices')).toBe(0)
  })

  test('a record-reading view() is asked per row, counts included (CRUD index parity)', async () => {
    const handler = handlerWith({
      viewAny: () => true,
      viewScope: () => true,
      view: (_user: Actor | null, row: unknown) => Reflect.get(row as object, 'status') === 'paid',
    })
    expect(await answerValue(handler, '/sales/widgets/invoices')).toBe(2)
    expect(await answerValue(handler, '/sales/widgets/revenue')).toBe(910)
    const daily = await call(handler, '/sales/widgets/daily')
    const points = daily.body['points'] as { value: number }[]
    expect(points.reduce((sum, p) => sum + p.value, 0)).toBe(2)
  })
})

describe('class policies decide visibility', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [
      { total: '10.00', issued_on: '2026-11-18', owner_id: 7, status: 'paid' },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('viewAny refused: hidden from the layout, 404 for data, like a missing widget', async () => {
    const handler = handlerWith({ viewAny: () => false, viewScope: () => true })
    expect((await call(handler, '/sales')).body['widgets']).toEqual([])
    const data = await call(handler, '/sales/widgets/invoices')
    expect(data.status).toBe(404)
    expect(data.body).toEqual((await call(handler, '/sales/widgets/nope')).body)
  })

  test('a model without a policy is admins only, as a generated controller', async () => {
    const handler = handlerWith(undefined)
    expect((await call(handler, '/sales/widgets/invoices')).status).toBe(404)
    expect(await answerValue(handler, '/sales/widgets/invoices', ADMIN)).toBe(1)
    expect(ADMIN_ONLY_POLICY.before?.(USER, 'viewAny')).toBe(false)
  })

  test('without a policy registry every widget is hidden (fail closed)', async () => {
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: permissions(),
      now: () => NOW,
    })
    expect((await call(handler, '/sales')).body['widgets']).toEqual([])
    expect((await call(handler, '/sales/widgets/invoices', { actor: ADMIN })).status).toBe(404)
  })

  test('before() decides: true reads everything, false hides', async () => {
    const yes = handlerWith({ before: () => true })
    expect(await answerValue(yes, '/sales/widgets/revenue')).toBe(10)
    const no = handlerWith({ before: () => false, viewAny: () => true, viewScope: () => true })
    expect((await call(no, '/sales/widgets/revenue')).status).toBe(404)
  })

  // Policy results: only a literal `true` admits. `before()` answers for `view` only here (it falls
  // through for `viewAny`, which the policy's own method allows), so the answer reaches the list
  // scope; `viewScope` would allow every row, so any row counted means the answer admitted.
  test.each([
    ['a string', 'yes'],
    ['an empty object', {}],
    ['an object', { allowed: true }],
    ['a number', 1],
    ['an array', [true]],
    ['a promise (an async before)', Promise.resolve(true)],
    ['null', null],
    ['false', false],
  ])('before() answering %s for view admits no row', async (_label, answer: unknown) => {
    const handler = handlerWith({
      before: (_user: Actor | null, ability: string) => (ability === 'view' ? answer : undefined),
      viewAny: () => true,
      viewScope: () => true,
    } as unknown as Policy<unknown>)
    expect(await answerValue(handler, '/sales/widgets/invoices')).toBe(0)
    // And it never skips the policy's readable fields the way a literal `true` does.
    const bounded = handlerWith({
      before: (_user: Actor | null, ability: string) => (ability === 'view' ? answer : undefined),
      viewAny: () => true,
      viewScope: () => true,
      readableFields: () => ['status'],
    } as unknown as Policy<unknown>)
    expect((await call(bounded, '/sales/widgets/revenue')).status).toBe(404)
  })

  test('before() answering a literal true for view reads every row and every field', async () => {
    const handler = handlerWith({
      before: (_user: Actor | null, ability: string) => (ability === 'view' ? true : undefined),
      viewAny: () => true,
      readableFields: () => ['status'],
    })
    expect(await answerValue(handler, '/sales/widgets/invoices')).toBe(1)
    expect(await answerValue(handler, '/sales/widgets/revenue')).toBe(10)
  })

  test('a before() answering a rejected promise for view admits no row and leaves no unhandled rejection', async () => {
    const handler = handlerWith({
      before: (_user: Actor | null, ability: string) =>
        ability === 'view' ? Promise.reject(new Error('policy store unavailable')) : undefined,
      viewAny: () => true,
      viewScope: () => true,
    } as unknown as Policy<unknown>)
    const unhandled: unknown[] = []
    const record = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', record)
    try {
      expect(await answerValue(handler, '/sales/widgets/invoices')).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      process.off('unhandledRejection', record)
    }
    expect(unhandled).toEqual([])
  })

  test('an async before() is refused outright (the gate sees a promise, not true)', async () => {
    const handler = handlerWith({
      before: async () => true,
      viewAny: () => true,
      viewScope: () => true,
    } as unknown as Policy<unknown>)
    expect((await call(handler, '/sales/widgets/invoices')).status).toBe(404)
    expect((await call(handler, '/sales')).body['widgets']).toEqual([])
  })

  test('a before() that throws answers 500, never "allowed"', async () => {
    const always = handlerWith({
      before: () => {
        throw new Error('policy store unavailable')
      },
      viewAny: () => true,
      viewScope: () => true,
    })
    expect((await call(always, '/sales/widgets/invoices')).status).toBe(500)
    const onView = handlerWith({
      before: (_user: Actor | null, ability: string) => {
        if (ability === 'view') throw new Error('policy store unavailable')
        return undefined
      },
      viewAny: () => true,
      viewScope: () => true,
    })
    expect((await call(onView, '/sales/widgets/invoices')).status).toBe(500)
  })

  test.each([
    ['allowed: a string', { allowed: 'yes', reason: 'x' }],
    ['allowed: a number', { allowed: 1, reason: 'x' }],
    ['allowed: an object', { allowed: {}, reason: 'x' }],
    ['a bare string', 'yes'],
    ['a bare true', true],
    ['null', null],
  ])('a PermissionProvider answering %s grants nothing', async (_label, decision: unknown) => {
    const odd = {
      ...permissions(),
      can: async () => decision as Decision,
    }
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: odd,
      policies: testPolicies({ Invoice: OPEN_POLICY }),
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(handler, '/sales')).status).toBe(404)
    expect((await call(handler, '/sales/widgets/invoices')).status).toBe(404)
    // The widget's own `invoice.viewAny` check: the dashboard opens, the model permission is odd
    // and its row filter is "no rows", so the widget is hidden.
    const base = permissions({ filters: { invoice: { op: 'false' } } })
    const widgetOnly = createDashboardsHandler({
      dashboards: [sales],
      permissions: {
        ...base,
        can: async (actor, action) =>
          action === 'invoice.viewAny' ? (decision as Decision) : base.can(actor, action),
      },
      policies: testPolicies({ Invoice: OPEN_POLICY }),
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(widgetOnly, '/sales')).status).toBe(200)
    expect((await call(widgetOnly, '/sales/widgets/invoices')).status).toBe(404)
  })

  test('a record-less view() decides the list scope once; one that reads the record fails closed', async () => {
    const recordLess = handlerWith({ viewAny: () => true, view: () => true })
    expect(await answerValue(recordLess, '/sales/widgets/invoices')).toBe(1)
    const noView = handlerWith({ viewAny: () => true })
    expect(await answerValue(noView, '/sales/widgets/invoices')).toBe(0)
    const sneaky = handlerWith({
      viewAny: () => true,
      view: (...args: unknown[]) => Reflect.get(args[1] as object, 'owner_id') === 7,
    })
    expect((await call(sneaky, '/sales/widgets/invoices')).status).toBe(500)
    const unscoped = handlerWith({
      viewAny: () => true,
      view: (_user: Actor | null, row: unknown) => row !== null,
    })
    expect((await call(unscoped, '/sales/widgets/invoices')).status).toBe(500)
  })

  test('malformed policy answers fail closed (500), never "allowed"', async () => {
    for (const viewScope of [() => 'all', () => [{ column: 'status' }], () => [{ anyOf: 'x' }]]) {
      const handler = handlerWith({ viewAny: () => true, viewScope } as unknown as Policy<unknown>)
      expect((await call(handler, '/sales/widgets/invoices')).status).toBe(500)
    }
    const fields = handlerWith({
      viewAny: () => true,
      viewScope: () => true,
      readableFields: () => [1],
    } as unknown as Policy<unknown>)
    expect((await call(fields, '/sales/widgets/revenue')).status).toBe(500)
  })

  test.each([
    ['revenue', ['status', 'issued_on'], 'sum over an unreadable field'],
    ['by_status', ['total', 'issued_on'], 'group by an unreadable field'],
    ['daily', ['total', 'status'], 'buckets on an unreadable date'],
  ])('%s is refused when the policy hides a field it reads (%s: %s)', async (widget, readable) => {
    const handler = handlerWith({
      viewAny: () => true,
      viewScope: () => true,
      readableFields: () => readable,
    })
    expect((await call(handler, `/sales/widgets/${widget}`)).status).toBe(404)
    const layout = (await call(handler, '/sales')).body['widgets'] as { name: string }[]
    expect(layout.map((w) => w.name)).not.toContain(widget)
    // A plain count reads no field and stays visible.
    expect(layout.map((w) => w.name)).toContain('invoices')
  })

  test('both authorities must allow: either one refusing hides the widget', async () => {
    const policyNo = handlerWith({ viewAny: () => false }, {})
    expect((await call(policyNo, '/sales/widgets/invoices')).status).toBe(404)
    const providerNo = handlerWith(OPEN_POLICY, { granted: ['dashboards.sales'] })
    expect((await call(providerNo, '/sales/widgets/invoices')).status).toBe(404)
    const filtered = handlerWith(new OwnInvoicesPolicy(), {
      filters: { invoice: { op: 'eq', field: 'status', value: 'sent' } },
    })
    expect(await answerValue(filtered, '/sales/widgets/invoices')).toBe(0)
  })

  test('an empty readable-field set means nothing readable: every widget reading a column is hidden', async () => {
    // What @strutvane/auth answers when every column needs a read role the actor lacks: a sum
    // grouped by a category must not reveal the masked values.
    const empty = handlerWith(OPEN_POLICY, { readable: [] })
    for (const widget of ['revenue', 'by_status', 'daily']) {
      expect((await call(empty, `/sales/widgets/${widget}`)).status, widget).toBe(404)
    }
    const layout = (await call(empty, '/sales')).body['widgets'] as { name: string }[]
    // Only the plain count, which reads no column, is left.
    expect(layout.map((w) => w.name)).toEqual(['invoices'])
    const strict = handlerWith(OPEN_POLICY, { readable: ['status'] })
    expect((await call(strict, '/sales/widgets/revenue')).status).toBe(404)
    // A provider without filterableFields has no field rules: the class policy decides.
    const none = handlerWith(OPEN_POLICY, {})
    expect(await answerValue(none, '/sales/widgets/revenue')).toBe(10)
  })

  test('a provider answering anything but a set is read as nothing readable (fail closed)', async () => {
    const odd = {
      ...permissions(),
      filterableFields: async () =>
        ['total', 'status', 'issued_on'] as unknown as ReadonlySet<string>,
    }
    const handler = createDashboardsHandler({
      dashboards: [sales],
      permissions: odd,
      policies: testPolicies({ Invoice: OPEN_POLICY }),
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(handler, '/sales/widgets/revenue')).status).toBe(404)
    expect((await call(handler, '/sales/widgets/invoices')).status).toBe(200)
  })

  test('a layout asks each permission and policy once (memoised per request)', async () => {
    const perms = permissions()
    const policies = testPolicies({ Invoice: OPEN_POLICY })
    const handler = createDashboardsHandler({
      dashboards: [sales, ops],
      permissions: perms,
      policies,
      now: () => NOW,
    })
    expect((await call(handler, '/sales')).body['widgets']).toHaveLength(4)
    expect(perms.calls.filter((c) => c === 'can:invoice.viewAny')).toHaveLength(1)
    expect(perms.calls.filter((c) => c === 'filter:invoice.viewAny')).toHaveLength(1)
    expect(policies.asked).toEqual(['Invoice'])
  })
})

describe('permission names (the resource) follow the framework', () => {
  class User extends Model('invoices') {}
  class ApiToken extends Model('invoices') {}

  test('the default resource is the class name in lowerCamel', () => {
    expect(permissionNameOf(Invoice)).toBe('invoice')
    expect(permissionNameOf(ApiToken)).toBe('apiToken')
    expect(stat({ name: 'n', label: 'N', model: Invoice, aggregate: count() }).resource).toBe(
      'invoice',
    )
  })

  test('a bare Model() has no name of its own and is refused', () => {
    expect(() => permissionNameOf(Model('invoices'))).toThrow(DashboardsDefinitionError)
  })

  test('identity models excluded from a wildcard grant stay unreachable', async () => {
    const connection = await openEngine('sqlite')
    try {
      const excluded = new Set(['user', 'apiToken', 'session', 'auditEvent'])
      // Like @strutvane/auth: `*` grants every `<resource>.viewAny` except the excluded resources.
      const can = (action: string): boolean =>
        action.startsWith('dashboards.') ||
        (action.endsWith('.viewAny') && !excluded.has(action.slice(0, -'.viewAny'.length)))
      const perms = {
        async can(_actor: Actor | null, action: string) {
          return { allowed: can(action), reason: 'test' }
        },
        async filterFor(_actor: Actor | null, action: string): Promise<QueryFilter> {
          return can(action) ? { op: 'true' } : { op: 'false' }
        },
      }
      const people = defineDashboard({
        name: 'people',
        label: 'People',
        permission: 'dashboards.people',
        widgets: [
          stat({ name: 'users', label: 'Users', model: User, aggregate: count() }),
          stat({ name: 'tokens', label: 'Tokens', model: ApiToken, aggregate: count() }),
          stat({ name: 'invoices', label: 'Invoices', model: Invoice, aggregate: count() }),
        ],
      })
      const handler = createDashboardsHandler({
        dashboards: [people],
        permissions: perms,
        policies: testPolicies({ User: OPEN_POLICY, ApiToken: OPEN_POLICY, Invoice: OPEN_POLICY }),
        now: () => NOW,
      })
      const widgets = (await call(handler, '/people')).body['widgets'] as { name: string }[]
      expect(widgets.map((w) => w.name)).toEqual(['invoices'])
      expect((await call(handler, '/people/widgets/users')).status).toBe(404)
      expect((await call(handler, '/people/widgets/tokens')).status).toBe(404)
    } finally {
      await connection.close()
    }
  })
})
