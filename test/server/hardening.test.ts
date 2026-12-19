/**
 * Column rules held to the framework's, each for the whole class:
 * - parity: every column the framework treats as sensitive (its names and `_<suffix>` endings),
 *   and every secret-like name dashboards' own layer knows, is unusable in every role (sum,
 *   date, groupBy) and never named in a "Usable: …" hint;
 * - internal (framework bookkeeping) tables are refused, whatever the column: flagged in the
 *   schema, on the framework's list, or any `team_*` table; except `users` (read through the
 *   app's own UserPolicy);
 * - a table grouped by a string column returns stored text as plain data: `__proto__`,
 *   `constructor` and `toString` are ordinary groups, on every in-process engine.
 */
import { type Connection, Model, registerSchema } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  asModel,
  type DashboardModel,
  isSecretName,
  widgetColumns,
} from '../../src/server/columns.ts'
import {
  count,
  DashboardsDefinitionError,
  defineDashboard,
  resolveWidget,
  stat,
  sum,
  table,
  trend,
  type Widget,
} from '../../src/server/define.ts'
import { createDashboardsHandler } from '../../src/server/handler.ts'
import {
  AuditTrail,
  ENGINES,
  NOW,
  OPEN_POLICY,
  openEngine,
  Post,
  permissions,
  SECRET_NAMES,
  Session,
  seedPosts,
  snapshot,
  TENANT_A,
  testPolicies,
  Vault,
} from '../support/fixture.ts'
import { call } from '../support/http.ts'

function refusal(widget: Widget): string {
  try {
    resolveWidget(widget)
  } catch (error) {
    expect(error).toBeInstanceOf(DashboardsDefinitionError)
    return (error as Error).message
  }
  throw new Error(`expected widget "${widget.name}" to be refused`)
}

describe('column rules', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('parity: no column the framework treats as sensitive is ever usable, or named', () => {
    expect([...widgetColumns(asModel(Vault)).keys()]).toEqual(['label'])
    // Untyped (not in the generated types): any column name compiles, as for an untyped model.
    const vault: DashboardModel = Vault
    const base = { name: 'w', label: 'W', model: vault } as const
    for (const name of SECRET_NAMES) {
      // The local layer alone catches every one of them too.
      expect(isSecretName(name), name).toBe(true)
      const widgets = [
        table({ ...base, aggregate: count(), groupBy: name }),
        stat({ ...base, aggregate: sum(`${name}_n`) }),
        stat({ ...base, aggregate: count(), dateField: `${name}_on` }),
        trend({
          ...base,
          aggregate: count(),
          dateField: `${name}_on`,
          interval: 'day',
          periods: ['7d'],
        }),
      ]
      for (const widget of widgets) {
        const message = refusal(widget)
        expect(message, name).not.toMatch(new RegExp(`Usable:[^.]*\\b${name}`))
        expect(message, name).not.toContain('long text')
      }
    }
    // Names that merely contain a secret word are not secrets.
    for (const plain of ['label', 'display_name', 'pinned_note', 'tokenizer', 'hashtags'])
      expect(isSecretName(plain), plain).toBe(false)
  })

  test('internal tables are refused, whatever the column', () => {
    const audit: DashboardModel = AuditTrail
    const base = { name: 'w', label: 'W', model: audit, aggregate: count() } as const
    for (const widget of [
      table({ ...base, groupBy: 'action' }),
      table({ ...base, groupBy: 'ip_address' }),
      stat({ ...base, dateField: 'created_at' }),
      stat(base),
    ])
      expect(refusal(widget)).toContain('audit_trail is an internal table')

    // Internal by name alone (an identity table), without the flag in the schema.
    const session: DashboardModel = Session
    expect(
      refusal(
        table({ name: 'w', label: 'W', model: session, aggregate: count(), groupBy: 'ip_address' }),
      ),
    ).toContain('sessions is an internal table')
    // `users` is the one internal table a dashboard may read: through the app's UserPolicy
    // (test/example.test.ts runs that path end to end).
  })
})

// Tables the framework treats as internal by name alone (no `internal` flag in the schema): one
// on its list, and a `team_*` membership table that is not on it (the prefix rule).
const teamOptions = {} as const
class TeamProject extends Model('team_projects' as 'invoices', teamOptions) {}
const tokenOptions = {} as const
class AccessToken extends Model('personal_access_tokens' as 'invoices', tokenOptions) {}

describe('internal by name: the framework list and every team_* table', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    const columns = [
      { name: 'id', kind: 'id', nullable: false },
      { name: 'name', kind: 'string', nullable: true, length: 80 },
      { name: 'created_at', kind: 'timestamp', nullable: true },
    ] as const
    registerSchema({
      ...snapshot,
      tables: {
        ...snapshot.tables,
        team_projects: { name: 'team_projects', columns: [...columns], indexes: [] },
        personal_access_tokens: {
          name: 'personal_access_tokens',
          columns: [...columns],
          indexes: [],
        },
      },
    })
  })
  afterAll(async () => {
    registerSchema(snapshot)
    await connection.close()
  })

  test('refused at definition check, and switched off (404, logged once) in the handler', async () => {
    const team: DashboardModel = TeamProject
    const token: DashboardModel = AccessToken
    expect(asModel(team).metadata().internal).toBe(true)
    const byTeam = table({
      name: 'by_team',
      label: 'T',
      model: team,
      aggregate: count(),
      groupBy: 'name',
    })
    const tokens = stat({ name: 'tokens', label: 'K', model: token, aggregate: count() })
    expect(refusal(byTeam)).toContain('team_projects is an internal table')
    expect(refusal(tokens)).toContain('personal_access_tokens is an internal table')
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
    const handler = createDashboardsHandler({
      dashboards: [
        defineDashboard({
          name: 'internal',
          label: 'Internal',
          permission: 'dashboards.internal',
          widgets: [byTeam, tokens],
        }),
      ],
      permissions: permissions(),
      policies: testPolicies({ TeamProject: OPEN_POLICY, AccessToken: OPEN_POLICY }),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (let i = 0; i < 2; i++) {
      expect((await call(handler, '/internal')).body['widgets']).toEqual([])
      expect((await call(handler, '/internal/widgets/by_team')).status).toBe(404)
      expect((await call(handler, '/internal/widgets/tokens')).status).toBe(404)
    }
    expect(errors).toEqual(['dashboards.widget_invalid', 'dashboards.widget_invalid'])
  })
})

describe.each(ENGINES)('stored text as group keys on %s', (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    const at = new Date('2026-11-10T00:00:00Z')
    await seedPosts(
      TENANT_A,
      ['__proto__', '__proto__', 'constructor', 'toString', 'hasOwnProperty'].map((name) => ({
        name,
        created_at: at,
      })),
    )
  })
  afterAll(async () => {
    await connection.close()
  })

  test('__proto__, constructor and friends are plain groups, never object properties', async () => {
    const dashboard = defineDashboard({
      name: 'keys',
      label: 'Keys',
      permission: 'dashboards.keys',
      widgets: [
        table({ name: 'by_name', label: 'N', model: Post, aggregate: count(), groupBy: 'name' }),
      ],
    })
    const handler = createDashboardsHandler({
      dashboards: [dashboard],
      permissions: permissions(),
      policies: testPolicies({ Post: OPEN_POLICY }),
      now: () => NOW,
      rateLimit: false,
    })
    const answer = await call(handler, '/keys/widgets/by_name')
    expect(answer.status).toBe(200)
    expect(answer.body['rows']).toEqual([
      { key: '__proto__', value: 2 },
      { key: 'constructor', value: 1 },
      { key: 'hasOwnProperty', value: 1 },
      { key: 'toString', value: 1 },
    ])
    // The keys are stored text, and the answer says so (like charts' `meta.openKeys`).
    expect(answer.body['openKeys']).toBe(true)
    // Nothing leaked onto a prototype while grouping.
    expect(Object.hasOwn(Object.prototype, 'value')).toBe(false)
    expect(({} as Record<string, unknown>)['key']).toBeUndefined()
  })
})
