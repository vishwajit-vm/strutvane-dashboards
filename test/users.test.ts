/**
 * `users`, the one internal table a dashboard may read, and only where that is safe:
 * - with tenancy off, or when `users` has a tenant column; with tenancy on, the skeleton's shared
 *   (`global`) `users` would count other tenants' people, so its widgets are switched off; when
 *   tenancy is unknown (a handler built without being told) they are switched off too (fail
 *   closed);
 * - `@strutvane/auth`'s bookkeeping columns (`two_factor_*`, `current_team_id`) are never usable;
 * - the provider learns tenancy from the app's database manager, else `config('tenancy')`;
 * - in a request without a tenant, widgets on tenant tables are left out of the layout (their
 *   data would answer 403 every time).
 */
import { DatabaseManagerToken, PolicyRegistryToken } from '@strutvane/framework'
import type { HttpRequestHookPayload, Logger } from '@strutvane/framework/contracts'
import {
  createApp,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import { type Connection, Model, registerSchema } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createDashboardsProvider } from '../src/provider.ts'
import { asModel, type DashboardModel, widgetColumns } from '../src/server/columns.ts'
import {
  count,
  DashboardsDefinitionError,
  defineDashboard,
  resolveWidget,
  stat,
  table,
  type Widget,
} from '../src/server/define.ts'
import { createDashboardsHandler } from '../src/server/handler.ts'
import {
  Invoice,
  NOW,
  OPEN_POLICY,
  openEngine,
  permissions,
  snapshot,
  testPolicies,
  USER,
} from './support/fixture.ts'
import { call } from './support/http.ts'

const userOptions = {} as const
/** The skeleton's users table: shared by every team (`{ global: true }`), no tenant column. */
class User extends Model('users' as 'invoices', userOptions) {}
const memberOptions = {} as const
/** A users table an app scoped to its tenant. */
class Member extends Model('tenant_users' as 'invoices', memberOptions) {}

const userColumns = [
  { name: 'id', kind: 'id', nullable: false },
  { name: 'name', kind: 'string', nullable: true, length: 80 },
  { name: 'email', kind: 'string', nullable: false, length: 255 },
  { name: 'email_verified_at', kind: 'timestamp', nullable: true },
  { name: 'two_factor_confirmed_at', kind: 'timestamp', nullable: true },
  { name: 'two_factor_last_step', kind: 'bigInteger', nullable: true },
  { name: 'current_team_id', kind: 'foreignId', nullable: true },
  { name: 'created_at', kind: 'timestamp', nullable: true },
] as const

const users: DashboardModel = User
const newUsers = stat({ name: 'new_users', label: 'New', model: users, aggregate: count() })
const verified = stat({
  name: 'verified',
  label: 'Verified',
  model: users,
  aggregate: count(),
  dateField: 'email_verified_at',
})

function refusal(widget: Widget, tenancy: boolean | undefined): string {
  try {
    resolveWidget(widget, { tenancy })
  } catch (error) {
    expect(error).toBeInstanceOf(DashboardsDefinitionError)
    return (error as Error).message
  }
  throw new Error(`expected widget "${widget.name}" to be refused`)
}

function recording(): Logger & { readonly lines: string[] } {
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

let connection: Connection
beforeAll(async () => {
  connection = await openEngine('sqlite')
  registerSchema({
    ...snapshot,
    tables: {
      ...snapshot.tables,
      users: { name: 'users', columns: [...userColumns], indexes: [], global: true },
      tenant_users: {
        name: 'tenant_users',
        columns: [
          ...userColumns,
          { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        ],
        indexes: [],
      },
    },
  })
})
afterAll(async () => {
  registerSchema(snapshot)
  await connection.close()
})

describe('users and tenancy', () => {
  test('readable with tenancy off; switched off with tenancy on or unknown', () => {
    expect(resolveWidget(newUsers, { tenancy: false }).widget).toBe(newUsers)
    expect(resolveWidget(verified, { tenancy: false }).dateField?.name).toBe('email_verified_at')
    expect(refusal(newUsers, true)).toContain("would count other tenants' records")
    expect(refusal(newUsers, undefined)).toContain('was not told whether tenancy is on')
    // The memo is per tenancy setting: an earlier "allowed" never leaks into another setting.
    expect(refusal(verified, true)).toContain('shared by every tenant')
  })

  test('a users table with a tenant column is readable with tenancy on', () => {
    const members: DashboardModel = Member
    // Not on the framework's internal list (`tenant_users`), so it's an app table anyway; the
    // check is about `users` itself, which needs the tenant column to be read with tenancy on.
    const widget = stat({ name: 'members', label: 'M', model: members, aggregate: count() })
    expect(resolveWidget(widget, { tenancy: true }).widget).toBe(widget)
  })

  test("auth's bookkeeping columns are never usable, on users or any table", () => {
    const usable = [...widgetColumns(asModel(User)).keys()]
    expect(usable).toEqual(['name', 'email', 'email_verified_at', 'created_at'])
    for (const name of ['two_factor_confirmed_at', 'two_factor_last_step', 'current_team_id']) {
      const widgets = [
        stat({ name: 'w', label: 'W', model: users, aggregate: count(), dateField: name }),
        table({ name: 'w', label: 'W', model: users, aggregate: count(), groupBy: name }),
      ]
      for (const widget of widgets) {
        const message = refusal(widget, false)
        expect(message, name).toContain(`"${name}" is not`)
        expect(message, name).not.toMatch(new RegExp(`Usable:[^.]*\\b${name}`))
      }
    }
  })

  test('a handler without `tenancy` switches users widgets off (404, logged once); with false it serves them', async () => {
    const people = defineDashboard({
      name: 'people',
      label: 'People',
      permission: 'dashboards.people',
      widgets: [newUsers],
    })
    const policies = testPolicies({ User: OPEN_POLICY })
    const logger = recording()
    const unknown = createDashboardsHandler({
      dashboards: [people],
      permissions: permissions(),
      policies,
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (let i = 0; i < 2; i++) {
      expect((await call(unknown, '/people')).body['widgets']).toEqual([])
      expect((await call(unknown, '/people/widgets/new_users')).status).toBe(404)
    }
    expect(logger.lines.filter((l) => l.startsWith('dashboards.widget_invalid'))).toHaveLength(1)
    const tenantOn = createDashboardsHandler({
      dashboards: [people],
      permissions: permissions(),
      policies,
      tenancy: true,
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(tenantOn, '/people/widgets/new_users')).status).toBe(404)
    const tenantOff = createDashboardsHandler({
      dashboards: [people],
      permissions: permissions(),
      policies,
      tenancy: false,
      now: () => NOW,
      rateLimit: false,
    })
    // A single-tenant app: requests carry no tenant.
    const layout = (await call(tenantOff, '/people', { tenantId: undefined })).body['widgets'] as {
      name: string
    }[]
    expect(layout.map((w) => w.name)).toEqual(['new_users'])
  })
})

describe('the request-time guard on shared tables', () => {
  test('told tenancy is off, a request that carries a tenant still never reads users', async () => {
    const people = defineDashboard({
      name: 'people',
      label: 'People',
      permission: 'dashboards.people',
      widgets: [
        newUsers,
        stat({ name: 'invoices', label: 'I', model: Invoice, aggregate: count() }),
      ],
    })
    const logger = recording()
    const handler = createDashboardsHandler({
      dashboards: [people],
      permissions: permissions(),
      policies: testPolicies({ User: OPEN_POLICY, Invoice: OPEN_POLICY }),
      tenancy: false,
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (let i = 0; i < 2; i++) {
      // `call` sends TENANT_A by default: the request runs with tenancy on.
      const layout = (await call(handler, '/people')).body['widgets'] as { name: string }[]
      expect(layout.map((w) => w.name)).toEqual(['invoices'])
      const off = await call(handler, '/people/widgets/new_users')
      expect(off.status).toBe(404)
      expect(off.body).toEqual((await call(handler, '/people/widgets/nope')).body)
    }
    const reports = logger.lines.filter((l) => l.startsWith('dashboards.widget_invalid'))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('shared by every tenant')
    // Without a tenant in the request (tenancy off), the same widget is in the layout again.
    const single = (await call(handler, '/people', { tenantId: undefined })).body['widgets'] as {
      name: string
    }[]
    expect(single.map((w) => w.name)).toEqual(['new_users'])
  })
})

describe('the provider learns tenancy from the app', () => {
  const people = defineDashboard({
    name: 'people',
    label: 'People',
    permission: 'dashboards.people',
    widgets: [newUsers],
  })

  async function bootWith(
    config: Record<string, unknown>,
    tenantColumn?: string | undefined | null,
  ): Promise<{ readonly errors: string[]; readonly widgets: () => Promise<unknown> }> {
    const app = createApp({
      config,
      providers: [createDashboardsProvider({ dashboards: [people] })],
    })
    const logger = recording()
    app.container.value(LoggerToken, logger)
    app.container.value(PermissionProviderToken, permissions())
    app.container.value(PolicyRegistryToken, testPolicies({ User: OPEN_POLICY }) as never)
    if (tenantColumn !== null)
      app.container.value(DatabaseManagerToken, { tenantColumn: () => tenantColumn } as never)
    await app.boot()
    const hooks = app.make(HooksToken)
    return {
      errors: logger.lines.filter((l) => l.startsWith('dashboards.widget_invalid')),
      async widgets() {
        const payload: HttpRequestHookPayload = {
          request: new Request('http://app.test/api/_dashboards/people'),
          actor: USER,
          // A single-tenant request; with tenancy on the widget is gone at boot anyway.
          tenant: undefined,
        }
        const out = (await hooks.run('http.onRequest', payload)) as HttpRequestHookPayload
        const response = out.response
        if (response === undefined) throw new Error('the dashboards hook did not answer')
        return ((await response.json()) as { widgets: unknown[] }).widgets
      },
    }
  }

  test('database manager: tenancy on → switched off at boot; off → served', async () => {
    const on = await bootWith({}, 'team_id')
    expect(on.errors).toHaveLength(1)
    expect(on.errors[0]).toContain('shared by every tenant')
    expect(await on.widgets()).toEqual([])
    const off = await bootWith({}, undefined)
    expect(off.errors).toEqual([])
    expect(await off.widgets()).toEqual([expect.objectContaining({ name: 'new_users' })])
  })

  test('without a database manager: config("tenancy").enabled, else off (the framework default)', async () => {
    const on = await bootWith({ tenancy: { enabled: true, column: 'team_id' } }, null)
    expect(on.errors).toHaveLength(1)
    const off = await bootWith({ tenancy: { enabled: false } }, null)
    expect(off.errors).toEqual([])
    const none = await bootWith({}, null)
    expect(none.errors).toEqual([])
  })
})

describe('a request without a tenant', () => {
  test('widgets on tenant tables are left out of the layout; their data still answers 403', async () => {
    const mixed = defineDashboard({
      name: 'mixed',
      label: 'Mixed',
      permission: 'dashboards.mixed',
      widgets: [
        stat({ name: 'invoices', label: 'I', model: Invoice, aggregate: count() }),
        newUsers,
      ],
    })
    const handler = createDashboardsHandler({
      dashboards: [mixed],
      permissions: permissions(),
      policies: testPolicies({ Invoice: OPEN_POLICY, User: OPEN_POLICY }),
      tenancy: false,
      now: () => NOW,
      rateLimit: false,
    })
    // In a tenant request `users` is left out too (the request-time guard: shared by every tenant).
    const inTenant = (await call(handler, '/mixed')).body['widgets'] as { name: string }[]
    expect(inTenant.map((w) => w.name)).toEqual(['invoices'])
    const noTenant = (await call(handler, '/mixed', { tenantId: undefined })).body['widgets'] as {
      name: string
    }[]
    expect(noTenant.map((w) => w.name)).toEqual(['new_users'])
    expect((await call(handler, '/mixed/widgets/invoices', { tenantId: undefined })).status).toBe(
      403,
    )
  })
})
