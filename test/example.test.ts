/**
 * What `node strut add dashboards` leaves in a skeleton app, run for real (acceptance run
 * 2026-12-12, J-03):
 * - the generated `app/dashboards/index.ts` and provider type-check with the app's strict settings
 *   and boot through the framework, serving an empty list until the developer adds a dashboard;
 * - why there is no example on `User`: with the skeleton's own `UserPolicy` an admin sees nothing
 *   of a users dashboard, and only a rule the developer writes in their policy opens it.
 *
 * The generated files are used as they are, in a temporary app under the repo's git-ignored
 * `.vitest/` folder (so `@strutvane/framework` resolves from this repo). Only the
 * `@strutvane/dashboards/*` specifiers point at `src/`, because `dist/` is built after the tests.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Policy } from '@strutvane/framework'
import type { Actor, HttpRequestHookPayload, Logger } from '@strutvane/framework/contracts'
import {
  createApp,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
} from '@strutvane/framework/core'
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
import { INSTALL_PATHS, installer } from '../src/installer.ts'
import { count, type Dashboard, defineDashboard, stat, type Widget } from '../src/server/define.ts'
import { createDashboardsHandler } from '../src/server/handler.ts'
import { NOW, permissions, testPolicies } from './support/fixture.ts'
import { call } from './support/http.ts'
import { SKELETON_USER_MODEL, SKELETON_USER_POLICY } from './support/skeleton.ts'

const REPO = resolve(import.meta.dirname, '..')
const USER_POLICY = 'app/policies/user.policy.ts'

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

/** Import a module of the temporary app. */
async function load<T>(path: string): Promise<T> {
  return (await import(pathToFileURL(path).href)) as T
}

/** Point an `@strutvane/dashboards/<subpath>` import of a generated file at this repo's `src/`. */
function useSource(file: string, specifier: string, source: string): void {
  const target = relative(dirname(file), join(REPO, 'src', source)).replace(/\\/g, '/')
  const text = readFileSync(file, 'utf8')
  if (!text.includes(`'${specifier}'`)) throw new Error(`${file} does not import ${specifier}`)
  writeFileSync(file, text.replace(`'${specifier}'`, `'${target}'`))
}

const quiet: Logger = {
  child: () => quiet,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
  isLevelEnabled: () => true,
  flush: async () => undefined,
}

describe('the installed files on a skeleton app (J-03)', () => {
  let root: string
  let connection: Connection

  beforeAll(async () => {
    mkdirSync(join(REPO, '.vitest'), { recursive: true })
    root = mkdtempSync(join(REPO, '.vitest', 'example-'))
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    mkdirSync(join(root, 'app', 'policies'), { recursive: true })
    writeFileSync(join(root, INSTALL_PATHS.userModel), SKELETON_USER_MODEL)
    writeFileSync(join(root, USER_POLICY), SKELETON_USER_POLICY)
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(readFileSync(join(root, USER_POLICY), 'utf8')).toBe(SKELETON_USER_POLICY)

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
  })

  afterAll(async () => {
    await connection.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('the generated index and provider type-check with strict settings', () => {
    const index = join(root, INSTALL_PATHS.dashboards)
    const provider = join(root, INSTALL_PATHS.provider)
    writeFileSync(
      join(root, 'tsconfig.check.json'),
      JSON.stringify({
        // Not named tsconfig.json, so Vite's transform of these files never reads it.
        extends: relative(root, join(REPO, 'tsconfig.base.json')).replace(/\\/g, '/'),
        compilerOptions: {
          noEmit: true,
          // An app's settings: no declaration output (so no isolatedDeclarations rule).
          declaration: false,
          declarationMap: false,
          isolatedDeclarations: false,
          types: ['node'],
          paths: {
            '@strutvane/dashboards/server': [join(REPO, 'src', 'server', 'index.ts')],
            '@strutvane/dashboards/provider': [join(REPO, 'src', 'provider.ts')],
          },
        },
        files: [index, provider],
      }),
    )
    const tsc = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc')
    // Throws (with tsc's output) on any type error.
    execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.check.json')], {
      stdio: 'pipe',
    })
  }, 120_000)

  test('they boot: the provider serves an empty dashboard list until you add one', async () => {
    const index = join(root, INSTALL_PATHS.dashboards)
    const providerFile = join(root, INSTALL_PATHS.provider)
    useSource(index, '@strutvane/dashboards/server', 'server/index.ts')
    useSource(providerFile, '@strutvane/dashboards/provider', 'provider.ts')
    const { dashboards } = await load<{ dashboards: readonly Dashboard[] }>(index)
    expect(dashboards).toEqual([])
    const provider = (await load<{ default: Provider }>(providerFile)).default
    const app = createApp({ config: {}, providers: [provider] })
    app.container.value(LoggerToken, quiet)
    app.container.value(PermissionProviderToken, permissions())
    await app.boot()
    const payload: HttpRequestHookPayload = {
      request: new Request('http://app.test/api/_dashboards'),
      actor: ADMIN,
      tenant: undefined,
    }
    const out = (await app
      .make(HooksToken)
      .run('http.onRequest', payload)) as HttpRequestHookPayload
    expect(out.response?.status).toBe(200)
    expect(await out.response?.json()).toEqual({ version: 1, dashboards: [] })
  })

  describe('why there is no example on User: a users dashboard needs a rule in your UserPolicy', () => {
    let users: Dashboard
    let skeletonPolicy: Policy<unknown>

    beforeAll(async () => {
      const { User } = await load<{ User: Widget['model'] }>(join(root, INSTALL_PATHS.userModel))
      users = defineDashboard({
        name: 'users',
        label: 'Users',
        permission: 'dashboards.users',
        widgets: [
          stat({
            name: 'new_users',
            label: 'New users',
            model: User as never,
            aggregate: count(),
            dateField: 'created_at' as never,
            periods: ['30d'],
          }),
        ],
      })
      const PolicyClass = (await load<{ default: unknown }>(join(root, USER_POLICY))).default
      if (typeof PolicyClass !== 'function') throw new Error('the policy file exports no class')
      skeletonPolicy = Reflect.construct(PolicyClass, []) as Policy<unknown>
    })

    const handlerWith = (policy: Policy<unknown>) =>
      createDashboardsHandler({
        dashboards: [users],
        permissions: permissions({ granted: ['dashboards.users', 'user.viewAny'] }),
        policies: testPolicies({ User: policy }),
        // The skeleton app: tenancy off (config/tenancy.ts), so `users` may be read.
        tenancy: false,
        now: () => NOW,
      })

    test("with the skeleton's UserPolicy even an admin sees nothing (no viewAny: deny by default)", async () => {
      const handler = handlerWith(skeletonPolicy)
      const layout = await call(handler, '/users', { actor: ADMIN, tenantId: undefined })
      expect(layout.status).toBe(200)
      expect(layout.body['widgets']).toEqual([])
      const data = await call(handler, '/users/widgets/new_users', {
        actor: ADMIN,
        tenantId: undefined,
      })
      expect(data.status).toBe(404)
    })

    test('the UserPolicy the README shows opens it to admins only, with every row counted', async () => {
      // The ```ts block of the README that starts with this line, written as the app's policy.
      const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
      const block = /```ts\n(\/\/ app\/policies\/user\.policy\.ts\n[\s\S]*?)```/.exec(readme)?.[1]
      if (block === undefined) throw new Error('README.md has no UserPolicy example')
      const file = join(root, 'app', 'policies', 'readme-user.policy.ts')
      writeFileSync(file, block)
      const PolicyClass = (await load<{ default: unknown }>(file)).default
      if (typeof PolicyClass !== 'function') throw new Error('the README policy exports no class')
      const handler = handlerWith(Reflect.construct(PolicyClass, []) as Policy<unknown>)
      const layout = await call(handler, '/users', { actor: ADMIN, tenantId: undefined })
      expect((layout.body['widgets'] as { name: string }[]).map((w) => w.name)).toEqual([
        'new_users',
      ])
      const data = await call(handler, '/users/widgets/new_users', {
        actor: ADMIN,
        tenantId: undefined,
      })
      expect(data.status).toBe(200)
      // Its view() reads the record, so the count reads rows and asks view() for each one: all 3.
      expect(data.body['value']).toBe(3)
      const member = await call(handler, '/users', { actor: MEMBER, tenantId: undefined })
      expect(member.body['widgets']).toEqual([])
    })
  })
})
