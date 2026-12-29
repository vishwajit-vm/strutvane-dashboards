/**
 * The project lead's dashboard (`test/support/posts.ts`) on real MySQL 8.4 and PostgreSQL 18
 * servers: the same numbers as node:sqlite and PGlite (`test/server/posts.test.ts`), through the
 * framework's query builder, and the two mistaken tables (unique `email`, long-text `content`)
 * switched off without breaking the rest.
 *
 * Why real servers: buckets are computed by each server's SQL (`aggregate()` with `bucket()`), and
 * MySQL's default collation (`utf8mb4_0900_ai_ci`) treats `Ada`, `ada` and `Adá` as equal in SQL;
 * dashboards must still keep them apart (a string table reads rows on MySQL/MariaDB), and never
 * count another tenant's rows. The last test compares the SQL path with the 0.2 row engine.
 *
 * Each server is a throwaway container with a unique name, bound to 127.0.0.1 on a random port
 * and removed afterwards (also on failure). No Docker files are written (ADR-0006). Without
 * Docker the suite is skipped, unless `STRUTVANE_TEST_DOCKER=require` (CI), where it fails.
 * `DASHBOARDS_IT_PREFIX` sets the container name prefix (default `sv-dashboards-it`).
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  Connection,
  connectMysqlFamily,
  pgDriver,
  runWithTenant,
  sql,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { resolveWidget } from '../../src/server/define.ts'
import { computeWidget, type EngineScope } from '../../src/server/engine.ts'
import {
  NOW,
  openPostsOn,
  type PostsDialect,
  seedPosts,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { computeWidget as legacyComputeWidget } from '../support/legacy-engine.ts'
import {
  content,
  expectLeadDashboard,
  OTHER_TENANT_POSTS,
  POSTS,
  postsHandler,
  WORKING,
} from '../support/posts.ts'

function docker(...args: string[]): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function dockerAvailable(): boolean {
  try {
    docker('version', '--format', '{{.Server.Version}}')
    return true
  } catch {
    return false
  }
}

const required = process.env['STRUTVANE_TEST_DOCKER'] === 'require'
const available = dockerAvailable()
if (required && !available)
  throw new Error('STRUTVANE_TEST_DOCKER=require, but Docker is not reachable. Start Docker.')

interface ServerEngine {
  readonly label: string
  readonly dialect: PostsDialect
  readonly image: string
  readonly port: string
  readonly env: (password: string) => string[]
  readonly open: (port: string, password: string) => Promise<Connection>
}

const ENGINES: readonly ServerEngine[] = [
  {
    label: 'MySQL 8.4',
    dialect: 'mysql',
    image: 'mysql:8.4',
    port: '3306',
    env: (password) => ['MYSQL_ROOT_PASSWORD', password, 'MYSQL_DATABASE', 'app'],
    open: async (port, password) =>
      new Connection(
        await connectMysqlFamily({
          uri: `mysql://root:${password}@127.0.0.1:${port}/app`,
          // MySQL 8 signs root in with caching_sha2_password, which needs the server's RSA public
          // key on a connection without TLS. Since 3.26 mysql2 refuses to fetch that key unless
          // asked (GHSA-f763-mv98-7rv9), because anyone on the network path could substitute
          // their own key and recover the password. No such path exists here: the server is a
          // container this run created, bound to 127.0.0.1 on a random port, with a random
          // password that dies with it. Test-only; the package's own code opens no connection.
          allowPublicKeyRetrieval: true,
        }),
      ),
  },
  {
    label: 'PostgreSQL 18',
    dialect: 'postgres',
    image: 'postgres:18.7-alpine',
    port: '5432',
    env: (password) => ['POSTGRES_PASSWORD', password, 'POSTGRES_DB', 'app'],
    open: async (port, password) =>
      new Connection(
        pgDriver({ connectionString: `postgres://postgres:${password}@127.0.0.1:${port}/app` }),
      ),
  },
]

/** Retry `open` until the server accepts a query (a fresh container takes a few seconds). */
async function connectWhenReady(
  open: () => Promise<Connection>,
  timeoutMs: number,
): Promise<Connection> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    let connection: Connection | undefined
    try {
      connection = await open()
      await connection.run(sqlSelectOne)
      return connection
    } catch (error) {
      last = error
      await connection?.close().catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  throw new Error(`the server did not become ready: ${String(last)}`)
}

const sqlSelectOne = sql`SELECT 1`

const prefix = process.env['DASHBOARDS_IT_PREFIX'] ?? 'sv-dashboards-it'

describe.skipIf(!available).each(ENGINES)("the lead's posts dashboard on $label", (engine) => {
  const name = `${prefix}-${engine.dialect}-${randomBytes(4).toString('hex')}`
  let connection: Connection | undefined
  const remove = (): void => {
    try {
      docker('rm', '-f', '-v', name)
    } catch {
      // already gone
    }
  }

  beforeAll(async () => {
    const password = randomBytes(12).toString('hex')
    const env = engine.env(password)
    const flags: string[] = []
    for (let i = 0; i < env.length; i += 2) flags.push('-e', `${env[i]}=${env[i + 1]}`)
    docker(
      'run',
      '--rm',
      '-d',
      '--name',
      name,
      ...flags,
      '-p',
      `127.0.0.1::${engine.port}`,
      engine.image,
    )
    try {
      const port = docker('port', name, `${engine.port}/tcp`).split('\n')[0]?.split(':').pop()
      if (port === undefined || port === '') throw new Error('could not read the mapped port')
      connection = await connectWhenReady(() => engine.open(port, password), 180_000)
      await openPostsOn(connection, engine.dialect)
      await seedPosts(TENANT_A, POSTS)
      await seedPosts(TENANT_B, OTHER_TENANT_POSTS)
    } catch (error) {
      await connection?.close().catch(() => undefined)
      remove()
      throw error
    }
  }, 240_000)

  afterAll(async () => {
    await connection?.close().catch(() => undefined)
    remove()
  })

  test('every valid widget answers the same numbers; the mistaken tables are switched off', async () => {
    await expectLeadDashboard(postsHandler())
  })

  test('the SQL aggregate path answers what the 0.2 row engine answered', async () => {
    const scope: EngineScope = {
      actor: USER,
      filter: { op: 'true' },
      maxRows: 1000,
      now: NOW,
    }
    let compared = 0
    for (const widget of content.widgets.filter((w) => WORKING.includes(w.name))) {
      const resolved = resolveWidget(widget)
      for (const period of widget.periods.length === 0 ? [undefined] : widget.periods) {
        const [now, before] = await runWithTenant(TENANT_A, async () => [
          await computeWidget('content', resolved, period, scope),
          await legacyComputeWidget('content', resolved, period, scope),
        ])
        expect(now, `${widget.name} ${String(period)}`).toEqual(before)
        compared += 1
      }
    }
    expect(compared).toBe(6)
  })
})
