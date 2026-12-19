/**
 * The project lead's dashboard on the `posts` table (0.2.0 report): stats on `created_at` and
 * `updated_at`, trends per day and per week, a table grouped by `name`, plus the two tables he
 * could have written by mistake (`email` is unique, `content` is long text), which must be
 * switched off without breaking the rest. Shared by the in-process engines
 * (`test/server/posts.test.ts`) and the real servers (`test/integration/posts.test.ts`), so every
 * engine is held to the same numbers.
 */
import { expect } from 'vitest'
import {
  count,
  type Dashboard,
  defineDashboard,
  stat,
  table,
  trend,
} from '../../src/server/define.ts'
import { createDashboardsHandler, type DashboardsHandler } from '../../src/server/handler.ts'
import type { TableData, TrendData } from '../../src/shared/contract.ts'
import {
  NOW,
  OPEN_POLICY,
  Post,
  type PostSeed,
  permissions,
  TENANT_A,
  testPolicies,
  USER,
} from './fixture.ts'
import { call } from './http.ts'

/** The lead's dashboard, with the two mistaken tables last. */
export const content: Dashboard = defineDashboard({
  name: 'content',
  label: 'Content',
  permission: 'dashboards.content',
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
    stat({
      name: 'updated',
      label: 'Updated',
      model: Post,
      aggregate: count(),
      dateField: 'updated_at',
      periods: ['7d'],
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
    trend({
      name: 'per_week',
      label: 'Posts per week',
      model: Post,
      aggregate: count(),
      dateField: 'created_at',
      interval: 'week',
      periods: ['12w'],
      chart: 'bar',
    }),
    table({
      name: 'by_name',
      label: 'Posts by author',
      model: Post,
      aggregate: count(),
      groupBy: 'name',
      limit: 10,
    }),
    // Mistakes: one row per post (a list of every e-mail address), and long text.
    table({
      name: 'by_email',
      label: 'By e-mail',
      model: Post,
      aggregate: count(),
      groupBy: 'email',
    }),
    table({
      name: 'by_content',
      label: 'By content',
      model: Post,
      aggregate: count(),
      groupBy: 'content',
    }),
  ],
})

/** The widgets that must keep working. */
export const WORKING: readonly string[] = ['posts', 'updated', 'per_day', 'per_week', 'by_name']

const at = (iso: string): Date => new Date(iso)

/**
 * The posts, around {@link NOW} (Wednesday 2026-11-18 12:00 UTC). `ada` and `Adá` equal `Ada`
 * under MySQL's default collation; dashboards must keep them apart on every engine.
 */
export const POSTS: readonly PostSeed[] = [
  { name: 'Ada', created_at: at('2026-11-18T09:00:00Z') },
  { name: 'Ada', created_at: at('2026-11-17T10:00:00Z') },
  { name: 'Ada', created_at: at('2026-11-10T10:00:00Z') },
  { name: 'Grace', created_at: at('2026-11-16T08:00:00Z') },
  { name: 'Grace', created_at: at('2026-11-02T08:00:00Z') },
  { name: 'Linus', created_at: at('2026-10-25T08:00:00Z') },
  // Before the 30-day window; edited yesterday.
  {
    name: 'Linus',
    created_at: at('2026-10-10T08:00:00Z'),
    updated_at: at('2026-11-17T08:00:00Z'),
  },
  { name: null, content: 'An anonymous post', created_at: at('2026-11-18T11:00:00Z') },
  { name: 'ada', content: 'Lower case', created_at: at('2026-11-15T08:00:00Z') },
  { name: 'Adá', content: 'With an accent', created_at: at('2026-11-15T08:00:00Z') },
]

/** Another tenant's posts: never counted for {@link TENANT_A}. */
export const OTHER_TENANT_POSTS: readonly PostSeed[] = [
  { name: 'Ada', created_at: at('2026-11-18T08:00:00Z') },
  { name: 'Mallory', created_at: at('2026-11-17T08:00:00Z') },
]

/**
 * The handler over {@link content}: everything granted, an open policy for posts.
 *
 * @example
 * const handler = postsHandler()
 */
export function postsHandler(
  logger?: Parameters<typeof createDashboardsHandler>[0]['logger'],
): DashboardsHandler {
  return createDashboardsHandler({
    dashboards: [content],
    permissions: permissions(),
    policies: testPolicies({ Post: OPEN_POLICY }),
    now: () => NOW,
    rateLimit: false,
    ...(logger === undefined ? {} : { logger }),
  })
}

/** What every engine must answer for {@link POSTS}. */
export const EXPECTED = {
  /** 30 days `[10-19 12:00, 11-18 12:00)`: 9; the 30 days before: 1. */
  posts30: { value: 9, previous: 1, change: 8 },
  /** 7 days `[11-11 12:00, 11-18 12:00)`: 6; the 7 days before: 1 (Ada on 11-10). */
  posts7: { value: 6, previous: 1, change: 5 },
  /** On `updated_at`: the six above plus the post edited yesterday. */
  updated7: 7,
  /** Non-empty days of the 30-day trend (every other day is 0); they sum to 9. */
  perDay: {
    '2026-10-25T00:00:00.000Z': 1,
    '2026-11-02T00:00:00.000Z': 1,
    '2026-11-10T00:00:00.000Z': 1,
    '2026-11-15T00:00:00.000Z': 2,
    '2026-11-16T00:00:00.000Z': 1,
    '2026-11-17T00:00:00.000Z': 1,
    '2026-11-18T00:00:00.000Z': 2,
  },
  /** Non-empty ISO weeks (Mondays) of the 12-week trend. */
  perWeek: {
    '2026-10-05T00:00:00.000Z': 1,
    '2026-10-19T00:00:00.000Z': 1,
    '2026-11-02T00:00:00.000Z': 1,
    '2026-11-09T00:00:00.000Z': 3,
    '2026-11-16T00:00:00.000Z': 4,
  },
  /** All time, top 10 by count, ties by key, the post without a name last. */
  byName: [
    { key: 'Ada', value: 3 },
    { key: 'Grace', value: 2 },
    { key: 'Linus', value: 2 },
    { key: 'Adá', value: 1 },
    { key: 'ada', value: 1 },
    { key: null, value: 1 },
  ],
} as const

/** The non-zero points of a trend, by bucket start. */
function nonZero(
  points: readonly { start: string; value: number | null }[],
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const point of points)
    if (point.value !== null && point.value !== 0) out[point.start] = point.value
  return out
}

/**
 * Check every widget of the lead's dashboard against {@link EXPECTED} on whatever engine the ORM
 * points at, and that the two mistaken tables are switched off (absent, 404 like a missing one).
 *
 * @example
 * await expectLeadDashboard(postsHandler())
 */
export async function expectLeadDashboard(handler: DashboardsHandler): Promise<void> {
  const ctx = { actor: USER, tenantId: TENANT_A }
  const layout = await call(handler, '/content', ctx)
  expect(layout.status).toBe(200)
  expect((layout.body['widgets'] as { name: string }[]).map((w) => w.name)).toEqual(WORKING)
  const missing = await call(handler, '/content/widgets/nope', ctx)
  for (const off of ['by_email', 'by_content']) {
    const answer = await call(handler, `/content/widgets/${off}`, ctx)
    expect(answer.status, off).toBe(404)
    expect(answer.body, off).toEqual(missing.body)
  }
  const posts30 = await call(handler, '/content/widgets/posts', ctx)
  expect(posts30.status).toBe(200)
  expect(posts30.body).toMatchObject(EXPECTED.posts30)
  expect((await call(handler, '/content/widgets/posts?period=7d', ctx)).body).toMatchObject(
    EXPECTED.posts7,
  )
  expect((await call(handler, '/content/widgets/updated', ctx)).body['value']).toBe(
    EXPECTED.updated7,
  )
  const perDay = (await call(handler, '/content/widgets/per_day', ctx)).body as unknown as TrendData
  expect(perDay.points).toHaveLength(30)
  expect(nonZero(perDay.points)).toEqual(EXPECTED.perDay)
  const perWeek = (await call(handler, '/content/widgets/per_week', ctx))
    .body as unknown as TrendData
  expect(perWeek.points).toHaveLength(12)
  expect(nonZero(perWeek.points)).toEqual(EXPECTED.perWeek)
  const byName = (await call(handler, '/content/widgets/by_name', ctx)).body as unknown as TableData
  expect(byName.rows).toEqual(EXPECTED.byName)
  expect(byName.truncated).toBe(false)
  // Grouped by a string column: the keys are stored text, and the answer says so.
  expect(byName.openKeys).toBe(true)
}
