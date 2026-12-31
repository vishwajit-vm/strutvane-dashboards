/**
 * Equivalence: the SQL aggregate path (`aggregate()`, framework 0.5) answers exactly what the
 * 0.2.x engine answered (counts in SQL, everything else from the rows, aggregated in JavaScript:
 * `test/support/legacy-engine.ts`, kept verbatim), on the same seeded data, on real engines
 * (node:sqlite and PGlite).
 *
 * The matrix: every function (count, sum, avg, min, max) over a decimal, an integer and a double
 * column (doubles hold binary fractions, so a float sum is exact in any order: the database adds
 * in its own order, JavaScript added in the order rows came back, and neither was specified);
 * stats with and without a period and comparison; trends by hour, day, week and month on a DATE
 * and a TIMESTAMP column; tables grouped by enum, boolean, foreign id, integer, decimal and string
 * columns with different limits; a row-level policy filter; a record-reading `view` (rows are
 * still read there); soft-deleted rows, another tenant's rows, NULLs everywhere and bucket edges.
 */
import type { QueryFilter } from '@strutvane/framework/contracts'
import {
  Builder,
  type Connection,
  OrmUsageError,
  runWithTenant,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import {
  type Aggregate,
  avg,
  type ColumnsOf,
  count,
  max,
  min,
  resolveWidget,
  stat,
  sum,
  table,
  trend,
  type Widget,
} from '../../src/server/define.ts'
import { computeWidget, type EngineScope } from '../../src/server/engine.ts'
import type { PeriodSpec } from '../../src/shared/contract.ts'
import {
  ENGINES,
  Invoice,
  NOW,
  openEngine,
  seedInvoices,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { computeWidget as legacyComputeWidget } from '../support/legacy-engine.ts'

type InvoiceAggregate = Aggregate<ColumnsOf<typeof Invoice>>

/** A deterministic pseudo-random sequence (the same data on every run and engine). */
function sequence(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

const STATUSES = ['draft', 'sent', 'paid', 'void'] as const
const COUNTRIES = ['DE', 'de', 'FR', 'IN', 'US', null] as const
/** Binary fractions: exact in a double, so sums are order-independent. */
const DISCOUNTS = [0.25, 0.5, 1.75, 2.5, -0.75, 8, 0.125] as const
/** Bucket edges around NOW (Wednesday 2026-11-18 12:00): hour, day, week and month starts. */
const EDGES = [
  new Date('2026-11-18T10:59:59.999Z'),
  new Date('2026-11-18T11:00:00.000Z'),
  new Date('2026-11-15T23:59:59.999Z'),
  new Date('2026-11-16T00:00:00.000Z'),
  new Date('2026-10-31T23:59:59.999Z'),
  new Date('2026-11-01T00:00:00.000Z'),
]

async function seed(): Promise<void> {
  const random = sequence(20261229)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const day = (offset: number): string =>
    new Date(Date.UTC(2026, 10, 18) - offset * 86_400_000).toISOString().slice(0, 10)
  const rows = Array.from({ length: 160 }, (_, index) => ({
    customer_id: random() < 0.1 ? null : 1 + Math.floor(random() * 12),
    owner_id: random() < 0.5 ? 7 : 1,
    status: pick(STATUSES),
    paid: random() < 0.5,
    total:
      random() < 0.1
        ? null
        : `${random() < 0.1 ? '-' : ''}${Math.floor(random() * 5000)}.${String(Math.floor(random() * 100)).padStart(2, '0')}`,
    discount: random() < 0.15 ? null : pick(DISCOUNTS),
    quantity: Math.floor(random() * 8),
    country: pick(COUNTRIES),
    issued_on: random() < 0.08 ? null : day(Math.floor(random() * 400)),
    sent_at:
      index < EDGES.length
        ? (EDGES[index] ?? null)
        : random() < 0.1
          ? null
          : new Date(NOW.getTime() - Math.floor(random() * 400 * 86_400_000)),
  }))
  // A burst in the last day, so hourly trends have real buckets.
  for (let hour = 0; hour < 30; hour += 1)
    rows.push({
      ...(rows[hour] ?? rows[0]),
      sent_at: new Date(NOW.getTime() - Math.floor(random() * 26 * 3_600_000)),
    } as (typeof rows)[number])
  const created = await seedInvoices(TENANT_A, rows)
  // Soft-deleted rows are in the table but in no widget.
  await runWithTenant(TENANT_A, async () => {
    for (const model of created.slice(10, 20)) await model.delete()
  })
  // Another tenant's rows are never counted.
  await seedInvoices(
    TENANT_B,
    rows.slice(0, 30).map((row) => ({ ...row, total: '99999.99', quantity: 999 })),
  )
}

const AGGREGATES: readonly InvoiceAggregate[] = [
  count(),
  sum('total'),
  avg('total'),
  min('total'),
  max('total'),
  sum('quantity'),
  avg('quantity'),
  max('quantity'),
  sum('discount'),
  avg('discount'),
  min('discount'),
]

interface Case {
  readonly widget: Widget
  readonly periods: readonly (PeriodSpec | undefined)[]
}

function cases(): Case[] {
  const out: Case[] = []
  AGGREGATES.forEach((aggregate, index) => {
    const name = (kind: string) => `${kind.replaceAll('-', '_')}_${String(index)}`
    out.push({
      widget: stat({ name: name('all'), label: 'All', model: Invoice, aggregate }),
      periods: [undefined],
    })
    for (const dateField of ['issued_on', 'sent_at'] as const) {
      out.push({
        widget: stat({
          name: name(`stat-${dateField}`),
          label: 'Stat',
          model: Invoice,
          aggregate,
          dateField,
          periods: ['7d', '30d', '12m'],
          compare: true,
        }),
        periods: ['7d', '30d', '12m'],
      })
      for (const [interval, periods] of [
        ['hour', ['24h', '2d']],
        ['day', ['30d', '90d']],
        ['week', ['12w', '6m']],
        ['month', ['12m', '1y']],
      ] as const)
        out.push({
          widget: trend({
            name: name(`trend-${dateField}-${interval}`),
            label: 'Trend',
            model: Invoice,
            aggregate,
            dateField,
            interval,
            periods,
          }),
          periods,
        })
    }
    for (const groupBy of [
      'status',
      'paid',
      'customer_id',
      'quantity',
      'total',
      'country',
    ] as const) {
      if (aggregate.fn !== 'count' && aggregate.field === groupBy) continue
      for (const limit of [1, 3, 100])
        out.push({
          widget: table({
            name: name(`table-${groupBy}-${String(limit)}`),
            label: 'Table',
            model: Invoice,
            aggregate,
            groupBy,
            limit,
            dateField: 'sent_at',
            periods: ['1y', '30d'],
          }),
          periods: ['1y', '30d'],
        })
    }
  })
  return out
}

const OWN_ROWS: QueryFilter = { field: 'owner_id', op: 'eq', value: 7 }

async function compare(list: readonly Case[], extra: Partial<EngineScope> = {}): Promise<number> {
  const scope: EngineScope = {
    actor: USER,
    filter: { op: 'true' },
    maxRows: 100_000,
    now: NOW,
    ...extra,
  }
  let compared = 0
  for (const { widget, periods } of list) {
    const resolved = resolveWidget(widget)
    for (const period of periods) {
      const [now, before] = await runWithTenant(TENANT_A, async () => [
        await computeWidget('sales', resolved, period, scope),
        await legacyComputeWidget('sales', resolved, period, scope),
      ])
      expect(now, `${widget.name} ${String(period)}`).toEqual(before)
      compared += 1
    }
  }
  return compared
}

describe.each(ENGINES)(
  'SQL aggregates answer exactly what the 0.2 engine answered (%s)',
  (engine) => {
    let connection: Connection

    beforeAll(async () => {
      connection = await openEngine(engine)
      await seed()
    })
    afterAll(async () => {
      await connection.close()
    })

    test('every widget kind, function, interval and grouping (every row)', async () => {
      const list = cases()
      const expected = list.reduce((total, item) => total + item.periods.length, 0)
      expect(await compare(list)).toBe(expected)
    })

    test('with a row-level policy filter', async () => {
      const list = cases()
      const expected = list.reduce((total, item) => total + item.periods.length, 0)
      expect(await compare(list, { filter: OWN_ROWS })).toBe(expected)
    })

    test('a record-reading view still reads rows, with the same answers', async () => {
      const view = async (row: object): Promise<boolean> =>
        Object.hasOwn(row, 'paid') && Reflect.get(row, 'paid') === true
      const aggregate = vi.spyOn(Builder.prototype, 'aggregate')
      try {
        const list = cases().filter((_, index) => index % 5 === 0)
        const expected = list.reduce((total, item) => total + item.periods.length, 0)
        expect(await compare(list, { view })).toBe(expected)
        expect(aggregate).not.toHaveBeenCalled()
      } finally {
        aggregate.mockRestore()
      }
    })

    test('a refused aggregate (not_aggregatable) falls back to the rows', async () => {
      const refused = vi
        .spyOn(Builder.prototype, 'aggregate')
        .mockRejectedValue(new OrmUsageError('not_aggregatable', 'refused for the test'))
      try {
        const list = cases().filter((item) => item.widget.fn !== 'count')
        const sample = list.filter((_, index) => index % 7 === 0)
        const expected = sample.reduce((total, item) => total + item.periods.length, 0)
        expect(await compare(sample)).toBe(expected)
        expect(refused).toHaveBeenCalled()
      } finally {
        refused.mockRestore()
      }
    })

    test('the data really exercises the edges, through SQL only', async () => {
      // Guard against a matrix that passes because it is empty or never left the row path.
      const get = vi.spyOn(Builder.prototype, 'get')
      try {
        const widget = trend({
          name: 'hourly',
          label: 'Hourly',
          model: Invoice,
          aggregate: sum('total'),
          dateField: 'sent_at',
          interval: 'hour',
          periods: ['24h'],
        })
        const data = await runWithTenant(TENANT_A, () =>
          computeWidget('sales', resolveWidget(widget), '24h', {
            actor: USER,
            filter: { op: 'true' },
            maxRows: 10,
            now: NOW,
          }),
        )
        if (data.kind !== 'trend') throw new Error('not a trend')
        expect(data.points.filter((point) => point.value !== 0).length).toBeGreaterThan(5)
        const countries = table({
          name: 'countries',
          label: 'Countries',
          model: Invoice,
          aggregate: count(),
          groupBy: 'country',
          limit: 10,
        })
        const grouped = await runWithTenant(TENANT_A, () =>
          computeWidget('sales', resolveWidget(countries), undefined, {
            actor: USER,
            filter: { op: 'true' },
            maxRows: 10,
            now: NOW,
          }),
        )
        if (grouped.kind !== 'table') throw new Error('not a table')
        // Case kept apart (sqlite and PostgreSQL compare bytes), NULL is a group.
        expect(grouped.rows.map((row) => row.key)).toEqual(
          expect.arrayContaining(['DE', 'de', null]),
        )
        expect(get).not.toHaveBeenCalled()
      } finally {
        get.mockRestore()
      }
    })
  },
)
