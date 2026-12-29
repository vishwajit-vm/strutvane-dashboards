/**
 * A widget asks for its model's **resource name**, the one the framework's CRUD API, resource
 * catalog and role map use, derived from the table (singular, lowerCamel), never from the class
 * name (vishwajit-vm/strutvane-dashboards#13). `@strutvane/charts` asks for the same name
 * (vishwajit-vm/strutvane-charts#18), so one role grant (`'invoice.*'`) opens the model's list,
 * its charts and its widgets.
 *
 * The provider here matches grants the way `@strutvane/auth`'s role map does: an exact name, `*`,
 * or `<resource>.*`. Everything else, including names that only look alike, is refused.
 */
import type {
  Actor,
  Decision,
  PermissionProvider,
  QueryFilter,
} from '@strutvane/framework/contracts'
import { type Connection, Model, registerSchema } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  count,
  dashboardPermissions,
  defineDashboard,
  permissionNameOf,
  stat,
} from '../../src/server/define.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import {
  Invoice,
  NOW,
  OPEN_POLICY,
  openEngine,
  snapshot,
  testPolicies,
} from '../support/fixture.ts'
import { call } from '../support/http.ts'

/** A model whose class name differs from its table's resource name (`Bill` on `invoices`). */
class Bill extends Model('invoices') {}

/** A role-map provider: exact, `*` and `<resource>.*` grants; deny by default. */
function roleMap(grants: readonly string[]): PermissionProvider {
  const allows = (action: string): boolean =>
    grants.some(
      (grant) =>
        grant === '*' ||
        grant === action ||
        (grant.endsWith('.*') && action.startsWith(grant.slice(0, -1))),
    )
  return {
    async can(_actor: Actor | null, action: string): Promise<Decision> {
      const ok = allows(action)
      return { allowed: ok, reason: ok ? 'allow:role' : 'default-deny' }
    },
    async filterFor(_actor: Actor | null, action: string): Promise<QueryFilter> {
      return allows(action) ? { op: 'true' } : { op: 'false' }
    },
  }
}

const billing = defineDashboard({
  name: 'billing',
  label: 'Billing',
  permission: 'dashboards.billing',
  widgets: [stat({ name: 'bills', label: 'Bills', model: Bill, aggregate: count() })],
})

async function opens(grants: readonly string[]): Promise<boolean> {
  const handler = createDashboardsHandler({
    dashboards: [billing],
    permissions: roleMap(['dashboards.billing', ...grants]),
    policies: testPolicies({ Bill: OPEN_POLICY }),
    now: () => NOW,
  })
  const widget = await call(handler, '/billing/widgets/bills')
  const listed = (await call(handler, '/billing')).body['widgets'] as { name: string }[]
  // The two answers must agree: a refused widget is neither served nor listed.
  expect(listed.some((w) => w.name === 'bills')).toBe(widget.status === 200)
  if (widget.status !== 200) expect(widget.status).toBe(404)
  return widget.status === 200
}

describe('the default resource is the table resource name', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test.each([[['invoice.*']], [['invoice.viewAny']], [['*']]])(
    '%j opens the widget',
    async (grants) => {
      expect(await opens(grants)).toBe(true)
    },
  )

  test.each([
    [['invoices.*']],
    [['invoices.viewAny']],
    [['Invoice.viewAny']],
    [['bill.viewAny']],
    [['bill.*']],
    [['invoiceLine.*']],
    [['invoic.*']],
    [['invoice']],
    [['invoice.view', 'invoice.create']],
    [['post.*', 'employee.*']],
  ])('the lookalike %j is refused like an unknown widget', async (grants) => {
    expect(await opens(grants)).toBe(false)
  })

  test('an explicit resource is asked as written: deny by default', async () => {
    const report = defineDashboard({
      name: 'report',
      label: 'Report',
      permission: 'dashboards.report',
      widgets: [
        stat({ name: 'n', label: 'N', model: Bill, aggregate: count(), resource: 'billing' }),
      ],
    })
    const handlerWith = (grants: readonly string[]) =>
      createDashboardsHandler({
        dashboards: [report],
        permissions: roleMap(['dashboards.report', ...grants]),
        policies: testPolicies({ Bill: OPEN_POLICY }),
        now: () => NOW,
      })
    expect((await call(handlerWith(['invoice.*']), '/report/widgets/n')).status).toBe(404)
    expect((await call(handlerWith(['billing.*']), '/report/widgets/n')).status).toBe(200)
    expect(dashboardPermissions([report])).toEqual(['billing.viewAny', 'dashboards.report'])
  })

  test('the name comes from the table, not the class, and matches dashboardPermissions()', () => {
    expect(permissionNameOf(Invoice)).toBe('invoice')
    expect(permissionNameOf(Bill)).toBe('invoice')
    expect(dashboardPermissions([billing])).toEqual(['dashboards.billing', 'invoice.viewAny'])
  })

  test('multi-word, irregular and uncountable tables follow the framework inflector', () => {
    const invoices = snapshot.tables['invoices']
    if (invoices === undefined) throw new Error('fixture has no invoices table')
    const names = ['invoice_lines', 'people', 'categories', 'statuses', 'warehouses', 'news']
    registerSchema({
      ...snapshot,
      tables: {
        ...snapshot.tables,
        ...Object.fromEntries(names.map((name) => [name, { ...invoices, name }])),
      },
    })
    class InvoiceLine extends Model('invoice_lines' as 'invoices') {}
    class Person extends Model('people' as 'invoices') {}
    class Category extends Model('categories' as 'invoices') {}
    class Status extends Model('statuses' as 'invoices') {}
    class Warehouse extends Model('warehouses' as 'invoices') {}
    class News extends Model('news' as 'invoices') {}
    expect(
      [InvoiceLine, Person, Category, Status, Warehouse, News].map((model) =>
        permissionNameOf(model),
      ),
    ).toEqual(['invoiceLine', 'person', 'category', 'status', 'warehouse', 'news'])
    // Back to the fixture schema for the tests after this one.
    registerSchema(snapshot)
  })

  test('the default is read on first use, so a widget can be defined before boot', () => {
    // Defining reads no schema: an unknown table only fails when the resource is first read.
    class Ghost extends Model('ghosts' as 'invoices') {}
    const ghost = stat({ name: 'ghosts', label: 'Ghosts', model: Ghost, aggregate: count() })
    expect(ghost.name).toBe('ghosts')
    expect(() => ghost.resource).toThrow(/ghosts/)
  })
})
