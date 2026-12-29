/**
 * The grants `node strut install:dashboards` and `make:dashboard` print
 * (vishwajit-vm/strutvane-auth#29: a team role's `*` doesn't cover `dashboards.<name>` or
 * `<model>.viewAny` yet). Every printed name is derived from the functions the handler and the
 * starter use, and these tests prove both ends: the handler asks for exactly
 * `dashboardPermissions(dashboards)`, and the CLI prints exactly those names for the dashboards it
 * describes, so the two can't drift apart.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandContext } from '@strutvane/framework/console'
import { type Connection, registerSchema } from '@strutvane/framework/database'
import { runInstaller } from '@strutvane/framework/devkit'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import commands, { dashboardTemplate } from '../src/commands.ts'
import {
  GUIDE_EXAMPLE,
  GUIDE_PERMISSIONS,
  installGrantsMessage,
  makeGrantsMessage,
  TEAM_WILDCARD_ISSUE,
  teamRoleLine,
} from '../src/install/grants.ts'
import { DASHBOARDS_TEMPLATE, installer, NEXT_STEPS } from '../src/installer.ts'
import {
  count,
  dashboardPermissions,
  defineDashboard,
  stat,
  table,
  trend,
} from '../src/server/define.ts'
import { dashboardPermissionFor, viewAnyPermission } from '../src/shared/permissions.ts'
import {
  clearTables,
  Invoice,
  OPEN_POLICY,
  openEngine,
  Post,
  permissions,
  snapshot,
  testPolicies,
} from './support/fixture.ts'
import { call, makeHandler, ops, sales } from './support/http.ts'

/** The guide's `content` dashboard in the generated `app/dashboards/index.ts`, switched on. */
const content = defineDashboard({
  name: GUIDE_EXAMPLE.dashboard,
  label: 'Content',
  permission: dashboardPermissionFor(GUIDE_EXAMPLE.dashboard),
  widgets: [
    stat({
      name: 'posts',
      label: 'Posts',
      model: Post,
      aggregate: count(),
      dateField: 'created_at',
      periods: ['30d', '7d'],
      compare: true,
    }),
    trend({
      name: 'per_day',
      label: 'Posts per day',
      model: Post,
      aggregate: count(),
      dateField: 'created_at',
      interval: 'day',
      periods: ['30d'],
    }),
    table({
      name: 'by_name',
      label: 'Posts by name',
      model: Post,
      aggregate: count(),
      groupBy: 'name',
    }),
  ],
})

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function app(): string {
  const root = mkdtempSync(join(tmpdir(), 'dashboards-grants-'))
  temps.push(root)
  mkdirSync(join(root, 'app', 'models'), { recursive: true })
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

describe('the permission names', () => {
  test('a dashboard checks its permission, a widget <resource>.viewAny', () => {
    // Default resources come from the registered schema (the table's resource name).
    registerSchema(snapshot)
    expect(viewAnyPermission('post')).toBe('post.viewAny')
    expect(dashboardPermissionFor('sales')).toBe('dashboards.sales')
    expect(dashboardPermissions([content])).toEqual(['dashboards.content', 'post.viewAny'])
    expect(dashboardPermissions([sales, ops, sales])).toEqual([
      'dashboards.ops',
      'dashboards.sales',
      'invoice.viewAny',
    ])
    const billing = defineDashboard({
      name: 'billing',
      label: 'Billing',
      permission: 'reports.billing',
      widgets: [
        stat({ name: 'n', label: 'N', model: Invoice, aggregate: count(), resource: 'billing' }),
      ],
    })
    expect(dashboardPermissions([billing])).toEqual(['billing.viewAny', 'reports.billing'])
  })

  describe('the handler asks for exactly dashboardPermissions()', () => {
    let connection: Connection
    beforeAll(async () => {
      connection = await openEngine('sqlite')
      await clearTables(connection)
    })
    afterAll(async () => {
      await connection.close()
    })

    test('list, layout and every widget of every dashboard', async () => {
      const access = permissions()
      const handler = makeHandler(
        {},
        { permissions: access, policies: testPolicies({ Invoice: OPEN_POLICY }), rateLimit: false },
      )
      await call(handler, '/')
      for (const dashboard of [sales, ops]) {
        await call(handler, `/${dashboard.name}`)
        for (const widget of dashboard.widgets)
          await call(handler, `/${dashboard.name}/widgets/${widget.name}`)
      }
      const asked = new Set(
        access.calls.filter((c) => c.startsWith('can:')).map((c) => c.slice('can:'.length)),
      )
      expect([...asked].sort()).toEqual(dashboardPermissions([sales, ops]))
    })
  })
})

describe('what install:dashboards prints', () => {
  test('the guide in app/dashboards/index.ts is the dashboard the message grants', () => {
    expect(DASHBOARDS_TEMPLATE).toContain(`name: '${content.name}',`)
    expect(DASHBOARDS_TEMPLATE).toContain(`permission: '${content.permission}',`)
    expect(DASHBOARDS_TEMPLATE).toContain('model: Post,')
    expect(GUIDE_PERMISSIONS).toEqual(dashboardPermissions([content]))
  })

  test('the rule, the team-role line for the guide dashboard and the scope warning, last', async () => {
    const result = await runInstaller(installer, { projectRoot: app() })
    expect(result.committed).toBe(true)
    const printed = result.messages.map((message) => message.message)
    // The last thing printed, after the next steps, so it only appears once every step succeeded.
    expect(printed.slice(-2)).toEqual([NEXT_STEPS, installGrantsMessage()])
    expect(printed.at(-1)).toBe(
      [
        "Permissions: a dashboard needs its own permission (make:dashboard gives it dashboards.<name>), and each widget needs <resource>.viewAny, where the resource is the widget's resource option or its model's resource name, from its table (posts: post.viewAny).",
        "Team roles: inside a team, '*' doesn't cover these yet (https://github.com/vishwajit-vm/strutvane-auth/issues/29), so name each one in config/auth.ts, for example for the content dashboard on Post:",
        "  owner: { scope: 'tenant', permissions: ['*', 'dashboards.content', 'post.viewAny'] },",
        'Grant a team role only widgets on team data (models with a tenantId column): on any other model, users included, the numbers cover every team.',
      ].join('\n'),
    )
    expect(printed.at(-1)).toContain(teamRoleLine(dashboardPermissions([content])))
    expect(printed.at(-1)).toContain(TEAM_WILDCARD_ISSUE)
  })

  test('the team-role line keeps * and quotes every name', () => {
    expect(teamRoleLine([])).toBe("  owner: { scope: 'tenant', permissions: ['*'] },")
    expect(teamRoleLine(['a.viewAny', 'b.viewAny'], 'member')).toBe(
      "  member: { scope: 'tenant', permissions: ['*', 'a.viewAny', 'b.viewAny'] },",
    )
  })
})

describe('what make:dashboard prints', () => {
  test("the new dashboard's own permission, in a team-role line", async () => {
    const root = app()
    const command = commands.find((c) => c.name === 'make:dashboard')
    if (command === undefined) throw new Error('make:dashboard is missing')
    const infos: string[] = []
    const out = {
      json: false,
      warnings: [],
      line: () => undefined,
      success: () => undefined,
      info: (t: string) => infos.push(t),
      warn: () => undefined,
      table: () => undefined,
      raw: () => undefined,
    }
    const ctx = {
      args: { name: 'sales-pipeline' },
      globals: { dryRun: false },
      out,
      requireProject: () => ({ root, packageJson: {} }),
    } as unknown as CommandContext
    await command.run(ctx)
    const permission = dashboardPermissionFor('sales-pipeline')
    expect(dashboardTemplate('sales-pipeline')).toContain(`permission: '${permission}',`)
    expect(infos.at(-1)).toBe(makeGrantsMessage('sales-pipeline'))
    expect(infos.at(-1)).toBe(
      [
        "Inside a team, '*' doesn't cover dashboards.sales-pipeline yet (https://github.com/vishwajit-vm/strutvane-auth/issues/29): name it in config/auth.ts, with <resource>.viewAny for each widget's model (Post: post.viewAny), for example:",
        "  owner: { scope: 'tenant', permissions: ['*', 'dashboards.sales-pipeline'] },",
      ].join('\n'),
    )
  })
})
