/**
 * The file `node strut make:dashboard content` writes (`dashboardTemplate`), with its commented
 * examples switched on as a developer would, on the project lead's `posts` table (name string,
 * content text, email string unique, timestamps):
 * - it type-checks with an app's strict settings;
 * - every example widget answers on a real engine (node:sqlite): stats on `created_at` and
 *   `updated_at`, trends per day and per week, a table grouped by `name`;
 * - the mistake the comment warns about (grouping by the unique `email`) is switched off at boot,
 *   reported with this file and line, while the rest of the dashboard keeps working.
 *
 * The file is written to a temporary app under the repo's git-ignored `.vitest/` folder (so
 * `@strutvane/framework` resolves from this repo); only `@strutvane/dashboards/server` points at
 * `src/`, because `dist/` is built after the tests.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PolicyRegistryToken } from '@strutvane/framework'
import type { HttpRequestHookPayload, Logger } from '@strutvane/framework/contracts'
import {
  createApp,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest'
import { dashboardTemplate } from '../src/commands.ts'
import { createDashboardsProvider } from '../src/provider.ts'
import { type Dashboard, defineDashboard, table } from '../src/server/define.ts'
import {
  NOW,
  OPEN_POLICY,
  openEngine,
  permissions,
  seedPosts,
  TENANT_A,
  testPolicies,
  USER,
} from './support/fixture.ts'
import { POSTS } from './support/posts.ts'

const REPO = resolve(import.meta.dirname, '..')

/** The stub with its examples switched on: the model import, the builders, every example line. */
function uncommented(stub: string): string {
  return stub
    .replace(
      "import { type Dashboard, defineDashboard } from '@strutvane/dashboards/server'",
      "import { count, type Dashboard, defineDashboard, stat, table, trend } from '@strutvane/dashboards/server'",
    )
    .replace(
      "// import { Post } from '../models/post.ts'",
      "import { Post } from '../models/post.ts'",
    )
    .split('\n')
    .map((line) => line.replace(/^( {4})\/\/ (?=(?:stat|trend|table)\(| {2})/, '$1'))
    .join('\n')
}

/**
 * What \`node strut migrate\` generates for the lead's posts table in \`.strutvane/types\` (the
 * shape of this repo's \`test/support/tables.ts\`), so the column names are typed as in an app.
 */
const POST_TYPES = `export {}

interface PostRow {
  id: number
  tenant_id: string
  name: string | null
  content: string | null
  email: string
  created_at: Date | null
  updated_at: Date | null
}

interface NewPost {
  name?: string | null
  content?: string | null
  email: string
}

declare module '@strutvane/framework/database' {
  interface TableRegistry {
    posts: { row: PostRow; insert: NewPost; update: Partial<NewPost>; json: object }
  }
}
`

const POST_MODEL = `import { Model } from '@strutvane/framework/database'

export class Post extends Model('posts') {}
`

describe('the make:dashboard stub, examples switched on', () => {
  let root: string
  let file: string
  let connection: Connection

  beforeAll(async () => {
    mkdirSync(join(REPO, '.vitest'), { recursive: true })
    root = mkdtempSync(join(REPO, '.vitest', 'stub-'))
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    mkdirSync(join(root, 'app', 'dashboards'), { recursive: true })
    writeFileSync(join(root, 'app', 'models', 'post.ts'), POST_MODEL)
    mkdirSync(join(root, '.strutvane', 'types'), { recursive: true })
    writeFileSync(join(root, '.strutvane', 'types', 'models.d.ts'), POST_TYPES)
    file = join(root, 'app', 'dashboards', 'content.ts')
    writeFileSync(file, uncommented(dashboardTemplate('content')))
    connection = await openEngine('sqlite')
    await seedPosts(TENANT_A, POSTS)
  })

  afterAll(async () => {
    await connection.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('every example line is switched on', () => {
    const text = readFileSync(file, 'utf8')
    expect(text).not.toMatch(/^ {4}\/\/ (?:stat|trend|table)\(/m)
    expect(text.match(/^ {4}(?:stat|trend|table)\(/gm)).toHaveLength(5)
  })

  test('it type-checks with strict settings', () => {
    writeFileSync(
      join(root, 'tsconfig.check.json'),
      JSON.stringify({
        extends: relative(root, join(REPO, 'tsconfig.base.json')).replace(/\\/g, '/'),
        compilerOptions: {
          noEmit: true,
          declaration: false,
          declarationMap: false,
          isolatedDeclarations: false,
          types: ['node'],
          paths: { '@strutvane/dashboards/server': [join(REPO, 'src', 'server', 'index.ts')] },
        },
        files: [join(root, '.strutvane', 'types', 'models.d.ts'), file],
      }),
    )
    const tsc = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc')
    try {
      execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.check.json')], {
        stdio: 'pipe',
        encoding: 'utf8',
      })
    } catch (error) {
      // Show tsc's own report, not just "Command failed".
      throw new Error(String(Reflect.get(error as object, 'stdout') ?? error))
    }
  }, 120_000)

  test('every example answers; a table grouped by the unique email is switched off alone', async () => {
    const source = readFileSync(file, 'utf8')
    const target = relative(dirname(file), join(REPO, 'src', 'server', 'index.ts')).replace(
      /\\/g,
      '/',
    )
    writeFileSync(file, source.replace("'@strutvane/dashboards/server'", `'${target}'`))
    const { content } = (await import(pathToFileURL(file).href)) as { content: Dashboard }
    const model = content.widgets[0]?.model
    if (model === undefined) throw new Error('the stub has no widget')
    // The mistake the comment warns about, added the way a developer would.
    const withMistake = defineDashboard({
      name: content.name,
      label: content.label,
      permission: content.permission,
      widgets: [
        ...content.widgets,
        table({
          name: 'by_email',
          label: 'By e-mail',
          model,
          aggregate: { fn: 'count' },
          groupBy: 'email',
        }),
      ],
    })
    const errors: string[] = []
    const logger: Logger = {
      child: () => logger,
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message, fields) => {
        errors.push(`${message} ${JSON.stringify(fields ?? {})}`)
      },
      fatal: () => undefined,
      isLevelEnabled: () => true,
      flush: async () => undefined,
    }
    const app = createApp({
      config: {},
      providers: [createDashboardsProvider({ dashboards: [withMistake] })],
    })
    app.container.value(LoggerToken, logger)
    app.container.value(PermissionProviderToken, permissions())
    app.container.value(PolicyRegistryToken, testPolicies({ Post: OPEN_POLICY }) as never)
    await app.boot()
    const ask = async (
      path: string,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const payload: HttpRequestHookPayload = {
        request: new Request(`http://app.test/api/_dashboards${path}`),
        actor: USER,
        tenant: { id: TENANT_A, strategy: 'shared' },
      }
      const out = (await app
        .make(HooksToken)
        .run('http.onRequest', payload)) as HttpRequestHookPayload
      if (out.response === undefined) throw new Error('not answered')
      return {
        status: out.response.status,
        body: (await out.response.json()) as Record<string, unknown>,
      }
    }
    // The examples' periods are relative to now: pin the clock to the seeded data's.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const layout = await ask('/content')
    expect((layout.body['widgets'] as { name: string }[]).map((w) => w.name)).toEqual([
      'new_posts',
      'updated_posts',
      'per_day',
      'per_week',
      'by_name',
    ])
    for (const widget of ['new_posts', 'updated_posts', 'per_day', 'per_week', 'by_name'])
      expect((await ask(`/content/widgets/${widget}`)).status, widget).toBe(200)
    expect((await ask('/content/widgets/new_posts')).body['value']).toBe(9)
    expect((await ask('/content/widgets/by_name')).body['rows']).toHaveLength(6)
    expect((await ask('/content/widgets/by_email')).status).toBe(404)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('"widget":"by_email"')
    expect(errors[0]).toContain('is unique in posts')
    expect(errors[0]).toContain('content-stub.test.ts:')
  })
})
