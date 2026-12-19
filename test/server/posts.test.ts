/**
 * The project lead's dashboard on his `posts` table (name string, content text, email string
 * unique, timestamps), on node:sqlite and PGlite: stats on `created_at`/`updated_at`, trends per
 * day and week and a table grouped by `name` all answer, while a table grouped by the unique
 * `email` or the long-text `content` is switched off (absent from the layout, 404 like a widget
 * that doesn't exist) and reported once. The same checks run on MySQL and PostgreSQL servers in
 * `test/integration/posts.test.ts`.
 */
import type { Logger } from '@strutvane/framework/contracts'
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { resolveWidget } from '../../src/server/define.ts'
import { ENGINES, openEngine, seedPosts, TENANT_A, TENANT_B } from '../support/fixture.ts'
import {
  content,
  expectLeadDashboard,
  OTHER_TENANT_POSTS,
  POSTS,
  postsHandler,
} from '../support/posts.ts'

function recordingLogger(): Logger & { readonly lines: string[] } {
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

describe.each(ENGINES)("the lead's posts dashboard on %s", (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    await seedPosts(TENANT_A, POSTS)
    await seedPosts(TENANT_B, OTHER_TENANT_POSTS)
  })
  afterAll(async () => {
    await connection.close()
  })

  test('every valid widget answers the same numbers; the mistaken tables are switched off', async () => {
    const logger = recordingLogger()
    const handler = postsHandler(logger)
    await expectLeadDashboard(handler)
    // Asked twice above (layout and data), reported once each.
    const reports = logger.lines.filter((line) => line.startsWith('dashboards.widget_invalid'))
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain('"widget":"by_email"')
    expect(reports[0]).toContain('is unique in posts')
    expect(reports[0]).toContain('test/support/posts.ts:')
    expect(reports[1]).toContain('"widget":"by_content"')
    expect(reports[1]).toContain('long text')
    await expectLeadDashboard(handler)
    expect(
      logger.lines.filter((line) => line.startsWith('dashboards.widget_invalid')),
    ).toHaveLength(2)
  })

  test('the reasons say how to fix it and list only usable columns', () => {
    const [, , , , , byEmail, byContent] = content.widgets
    if (byEmail === undefined || byContent === undefined) throw new Error('fixture changed')
    expect(() => resolveWidget(byEmail)).toThrow(
      /"email" is unique in posts, so every group would be one record.*Group by a column whose values repeat.*Usable: name\./,
    )
    expect(() => resolveWidget(byContent)).toThrow(/"content" is long text.*Usable: name\./)
  })
})
