/**
 * The example "overview" dashboard exactly as `node strut add dashboards` writes it into a
 * skeleton app, run against the skeleton's own `User` model and `UserPolicy` on a real SQLite
 * database (acceptance run 2026-12-12, J-03: an admin saw no widgets and both widget URLs were 404).
 *
 * The generated files are imported as they are, in a temporary app under the repo's git-ignored
 * `.vitest/` folder (so `@strutvane/framework` resolves from this repo). Only one line changes:
 * the `@strutvane/dashboards/server` import points at `src/`, because the package's own `dist/` is
 * built after the tests.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Policy } from '@strutvane/framework'
import type { Actor } from '@strutvane/framework/contracts'
import {
  Connection,
  configureOrm,
  registerSchema,
  type SchemaSnapshot,
  sql,
  sqliteDriver,
  useConnection,
} from '@strutvane/framework/database'
import { runInstaller } from '@strutvane/framework/devkit'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { USER_POLICY_PATH } from '../src/install/user-policy.ts'
import { INSTALL_PATHS, installer } from '../src/installer.ts'
import type { Dashboard } from '../src/server/define.ts'
import { createDashboardsHandler } from '../src/server/handler.ts'
import { NOW, permissions, testPolicies } from './support/fixture.ts'
import { call } from './support/http.ts'
import { SKELETON_USER_MODEL, SKELETON_USER_POLICY } from './support/skeleton.ts'

const REPO = resolve(import.meta.dirname, '..')

/** The skeleton's users table (its first migration), as the schema registry holds it. */
const USERS: SchemaSnapshot = {
  version: 1,
  tables: {
    users: {
      name: 'users',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'name', kind: 'string', nullable: false, length: 255 },
        { name: 'email', kind: 'string', nullable: false, length: 255 },
        { name: 'email_verified_at', kind: 'timestamp', nullable: true },
        { name: 'password', kind: 'string', nullable: true, length: 255 },
        { name: 'remember_token', kind: 'string', nullable: true, length: 100 },
        { name: 'created_at', kind: 'timestamp', nullable: true },
        { name: 'updated_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
  },
}

const ADMIN: Actor = { id: '1', type: 'user', roles: ['admin'], attrs: {} }
const MEMBER: Actor = { id: '2', type: 'user', roles: ['member'], attrs: {} }

/** What the app's auth grants both actors here: the dashboard and the users list permission. */
const GRANTED = ['dashboards.overview', 'user.viewAny']

/** Import a generated module (a fresh URL, so two copies never share a cache entry). */
async function load<T>(path: string): Promise<T> {
  return (await import(pathToFileURL(path).href)) as T
}

function policyOf(module: { readonly default: unknown }): Policy<unknown> {
  const PolicyClass = module.default
  if (typeof PolicyClass !== 'function') throw new Error('the policy file exports no class')
  return Reflect.construct(PolicyClass, []) as Policy<unknown>
}

describe('the installed example dashboard on a skeleton app (J-03)', () => {
  let root: string
  let connection: Connection
  let dashboards: readonly Dashboard[]
  let installedPolicy: Policy<unknown>
  let skeletonPolicy: Policy<unknown>

  beforeAll(async () => {
    mkdirSync(join(REPO, '.vitest'), { recursive: true })
    root = mkdtempSync(join(REPO, '.vitest', 'example-'))
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    mkdirSync(join(root, 'app', 'policies'), { recursive: true })
    writeFileSync(join(root, INSTALL_PATHS.userModel), SKELETON_USER_MODEL)
    writeFileSync(join(root, USER_POLICY_PATH), SKELETON_USER_POLICY)
    // The skeleton's policy before install, kept for the control case below.
    writeFileSync(join(root, 'app', 'policies', 'skeleton-user.policy.ts'), SKELETON_USER_POLICY)
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)

    const indexPath = join(root, INSTALL_PATHS.dashboards)
    const server = relative(dirname(indexPath), join(REPO, 'src', 'server', 'index.ts'))
    writeFileSync(
      indexPath,
      readFileSync(indexPath, 'utf8').replace(
        "'@strutvane/dashboards/server'",
        `'${server.replace(/\\/g, '/')}'`,
      ),
    )

    registerSchema(USERS)
    configureOrm({})
    connection = new Connection(sqliteDriver(':memory:'))
    await connection.run(sql`CREATE TABLE "users" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "name" VARCHAR(255) NOT NULL,
      "email" VARCHAR(255) NOT NULL UNIQUE,
      "email_verified_at" TEXT NULL,
      "password" VARCHAR(255) NULL,
      "remember_token" VARCHAR(100) NULL,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL
    )`)
    const yesterday = new Date(NOW.getTime() - 86_400_000).toISOString()
    for (const [name, email] of [
      ['Admin', 'admin@example.test'],
      ['Member', 'member@example.test'],
      ['Third', 'third@example.test'],
    ] as const)
      await connection.run(
        sql`INSERT INTO "users" ("name", "email", "created_at") VALUES (${name}, ${email}, ${yesterday})`,
      )
    useConnection(connection)

    dashboards = (await load<{ dashboards: readonly Dashboard[] }>(indexPath)).dashboards
    installedPolicy = policyOf(await load(join(root, USER_POLICY_PATH)))
    skeletonPolicy = policyOf(await load(join(root, 'app', 'policies', 'skeleton-user.policy.ts')))
  })

  afterAll(async () => {
    await connection.close()
    rmSync(root, { recursive: true, force: true })
  })

  const handlerWith = (policy: Policy<unknown>) =>
    createDashboardsHandler({
      dashboards,
      permissions: permissions({ granted: GRANTED }),
      policies: testPolicies({ User: policy }),
      now: () => NOW,
    })

  test('an admin sees both widgets and gets their numbers', async () => {
    const handler = handlerWith(installedPolicy)
    const layout = await call(handler, '/overview', { actor: ADMIN, tenantId: undefined })
    expect(layout.status).toBe(200)
    const widgets = layout.body['widgets'] as { name: string }[]
    expect(widgets.map((widget) => widget.name)).toEqual(['new_users', 'sign_ups'])

    const stat = await call(handler, '/overview/widgets/new_users', {
      actor: ADMIN,
      tenantId: undefined,
    })
    expect(stat.status).toBe(200)
    expect(stat.body['value']).toBe(3)

    const trend = await call(handler, '/overview/widgets/sign_ups', {
      actor: ADMIN,
      tenantId: undefined,
    })
    expect(trend.status).toBe(200)
    const points = trend.body['points'] as { value: number }[]
    expect(points.reduce((sum, point) => sum + point.value, 0)).toBe(3)
  })

  test('anyone else still sees no user numbers, even with the dashboard permission', async () => {
    const handler = handlerWith(installedPolicy)
    const layout = await call(handler, '/overview', { actor: MEMBER, tenantId: undefined })
    expect(layout.status).toBe(200)
    expect(layout.body['widgets']).toEqual([])
    const stat = await call(handler, '/overview/widgets/new_users', {
      actor: MEMBER,
      tenantId: undefined,
    })
    expect(stat.status).toBe(404)
  })

  test("control: with the skeleton's policy unchanged the admin sees nothing (the J-03 cause)", async () => {
    const handler = handlerWith(skeletonPolicy)
    const layout = await call(handler, '/overview', { actor: ADMIN, tenantId: undefined })
    expect(layout.body['widgets']).toEqual([])
    const stat = await call(handler, '/overview/widgets/new_users', {
      actor: ADMIN,
      tenantId: undefined,
    })
    expect(stat.status).toBe(404)
  })
})
