/** Small helpers for calling the dashboards handler like a browser would. */
import type { Actor } from '@strutvane/framework/contracts'
import {
  count,
  type Dashboard,
  defineDashboard,
  stat,
  sum,
  table,
  trend,
} from '../../src/server/define.ts'
import {
  createDashboardsHandler,
  type DashboardsHandler,
  type DashboardsHandlerOptions,
} from '../../src/server/handler.ts'
import {
  Invoice,
  NOW,
  OPEN_POLICY,
  permissions,
  TENANT_A,
  type TestPermissions,
  testPolicies,
  USER,
} from './fixture.ts'

/** What a call returned: the status, the parsed body and the headers. */
export interface Answer {
  readonly status: number
  readonly body: Record<string, unknown>
  readonly headers: Headers
}

/** The test dashboard: one widget of each kind on invoices. */
export const sales: Dashboard = defineDashboard({
  name: 'sales',
  label: 'Sales',
  permission: 'dashboards.sales',
  widgets: [
    stat({
      name: 'revenue',
      label: 'Revenue',
      model: Invoice,
      aggregate: sum('total'),
      dateField: 'issued_on',
      periods: ['30d', '7d'],
      compare: true,
      format: 'currency',
    }),
    stat({ name: 'invoices', label: 'Invoices', model: Invoice, aggregate: count() }),
    trend({
      name: 'daily',
      label: 'Daily',
      model: Invoice,
      aggregate: count(),
      dateField: 'issued_on',
      interval: 'day',
      periods: ['7d'],
    }),
    table({
      name: 'by_status',
      label: 'By status',
      model: Invoice,
      aggregate: count(),
      groupBy: 'status',
      limit: 5,
    }),
  ],
})

/** A second dashboard with its own permission. */
export const ops: Dashboard = defineDashboard({
  name: 'ops',
  label: 'Operations',
  permission: 'dashboards.ops',
  order: 1,
  widgets: [stat({ name: 'all', label: 'All', model: Invoice, aggregate: count() })],
})

/**
 * A handler over {@link sales} and {@link ops} with test permissions and a fixed clock.
 *
 * @example
 * const handler = makeHandler({ granted: ['dashboards.sales', 'invoice.viewAny'] })
 */
export function makeHandler(
  perms: TestPermissions = {},
  options: Partial<DashboardsHandlerOptions> = {},
): DashboardsHandler {
  return createDashboardsHandler({
    dashboards: [sales, ops],
    permissions: permissions(perms),
    policies: testPolicies({ Invoice: OPEN_POLICY }),
    now: () => NOW,
    ...options,
  })
}

/**
 * Call the handler with a path under the base (e.g. `/sales/widgets/revenue?period=7d`).
 *
 * @example
 * const { status, body } = await call(handler, '/sales')
 */
export async function call(
  handler: DashboardsHandler,
  path: string,
  context: { readonly actor?: Actor | null; readonly tenantId?: string | undefined } = {},
  method = 'GET',
): Promise<Answer> {
  const response = await handler.fetch(
    new Request(`http://app.test${handler.basePath}${path}`, { method }),
    {
      actor: context.actor === undefined ? USER : context.actor,
      ...('tenantId' in context
        ? context.tenantId === undefined
          ? {}
          : { tenantId: context.tenantId }
        : { tenantId: TENANT_A }),
    },
  )
  const text = await response.text()
  return {
    status: response.status,
    body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    headers: response.headers,
  }
}

/** The issue codes of a 422. */
export function issueCodes(answer: Answer): string[] {
  const issues = answer.body['issues']
  return Array.isArray(issues)
    ? issues.map((item) => String((item as Record<string, unknown>)['code']))
    : []
}
