/**
 * The aggregate engine on real engines (node:sqlite and PGlite): every widget kind and function,
 * period windows on DATE and TIMESTAMP columns, comparisons, trends (one grouped statement), soft deletes,
 * and the row cap. No SQL mocks: every number comes from the framework's query builder.
 */
import type { Connection } from '@strutvane/framework/database'
import { runWithoutTenant, runWithTenant, sql } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { WidgetColumn } from '../../src/server/columns.ts'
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
import { computeWidget, type EngineScope, hasOpenKeys } from '../../src/server/engine.ts'
import { DashboardsProblem } from '../../src/server/problems.ts'
import type { PeriodSpec, StatData, TableData, TrendData } from '../../src/shared/contract.ts'
import {
  clearTables,
  ENGINES,
  Invoice,
  NOW,
  openEngine,
  seedInvoices,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'

type InvoiceAggregate = Aggregate<ColumnsOf<typeof Invoice>>

const scope = { actor: USER, filter: { op: 'true' } as const, maxRows: 1000, now: NOW }

async function run(
  widget: Widget,
  period?: PeriodSpec,
  overrides: Partial<EngineScope> = {},
  tenant = TENANT_A,
) {
  return runWithTenant(tenant, () =>
    computeWidget('sales', resolveWidget(widget), period ?? widget.periods[0], {
      ...scope,
      ...overrides,
    }),
  )
}

const asStat = (data: unknown): StatData => data as StatData
const asTrend = (data: unknown): TrendData => data as TrendData
const asTable = (data: unknown): TableData => data as TableData

const statOn = (aggregate: InvoiceAggregate, compare = true): Widget =>
  stat({
    name: 'w',
    label: 'W',
    model: Invoice,
    aggregate,
    dateField: 'issued_on',
    periods: ['30d'],
    compare,
  })

describe.each(ENGINES)('engine on %s', (engine) => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine(engine)
    await clearTables(connection)
    const at = (iso: string) => new Date(iso)
    await seedInvoices(TENANT_A, [
      {
        total: '10.10',
        issued_on: '2026-11-18',
        sent_at: at('2026-11-18T09:00:00Z'),
        status: 'paid',
        country: 'DE',
        customer_id: 1,
        quantity: 2,
        discount: 0.5,
      },
      {
        total: '20.20',
        issued_on: '2026-11-10',
        sent_at: at('2026-11-10T10:00:00Z'),
        status: 'sent',
        country: 'DE',
        customer_id: 2,
        quantity: 3,
        discount: 0.25,
      },
      {
        total: '5.00',
        issued_on: '2026-10-25',
        sent_at: at('2026-10-25T10:00:00Z'),
        status: 'paid',
        country: 'FR',
        customer_id: 1,
      },
      {
        total: '100.00',
        issued_on: '2026-10-01',
        sent_at: at('2026-10-01T10:00:00Z'),
        status: 'void',
        country: 'US',
      },
      { total: null, issued_on: null, status: 'draft', country: null },
    ])
    const [deleted] = await seedInvoices(TENANT_A, [{ total: '999.00', issued_on: '2026-11-17' }])
    await runWithTenant(TENANT_A, async () => deleted?.delete())
    await seedInvoices(TENANT_B, [{ total: '1000.00', issued_on: '2026-11-18', country: 'DE' }])
  })
  afterAll(async () => {
    await connection.close()
  })

  describe('stat', () => {
    test('count over a rolling DATE window, vs the previous window', async () => {
      const data = asStat(await run(statOn(count())))
      expect(data).toMatchObject({ kind: 'stat', value: 3, previous: 1, change: 2, period: '30d' })
      expect(data.window).toEqual({
        from: '2026-10-19T12:00:00.000Z',
        to: '2026-11-18T12:00:00.000Z',
      })
      expect(data.previousWindow?.to).toBe('2026-10-19T12:00:00.000Z')
    })

    test('sum is exact for decimals; the change is relative to |previous|', async () => {
      const data = asStat(await run(statOn(sum('total'))))
      expect(data.value).toBe(35.3)
      expect(data.previous).toBe(100)
      expect(data.change).toBeCloseTo(-0.647, 3)
    })

    test('avg, min and max skip NULLs', async () => {
      expect(asStat(await run(statOn(avg('total'), false))).value).toBeCloseTo(35.3 / 3, 10)
      expect(asStat(await run(statOn(min('total'), false))).value).toBe(5)
      expect(asStat(await run(statOn(max('total'), false))).value).toBe(20.2)
      expect(asStat(await run(statOn(sum('discount'), false))).value).toBeCloseTo(0.75, 10)
      expect(asStat(await run(statOn(sum('quantity'), false))).value).toBe(6)
    })

    test('without compare there is no previous value', async () => {
      const data = asStat(await run(statOn(count(), false)))
      expect(data).toMatchObject({ previous: null, previousWindow: null, change: null })
    })

    test('all-time stats ignore periods and exclude soft-deleted rows', async () => {
      const all = stat({ name: 'all', label: 'All', model: Invoice, aggregate: count() })
      expect(asStat(await run(all))).toMatchObject({ value: 5, window: null, period: null })
      const total = stat({ name: 'total', label: 'T', model: Invoice, aggregate: sum('total') })
      expect(asStat(await run(total)).value).toBe(135.3)
    })

    test('a TIMESTAMP window is exact to the millisecond', async () => {
      const week = stat({
        name: 'sent',
        label: 'Sent',
        model: Invoice,
        aggregate: count(),
        dateField: 'sent_at',
        periods: ['7d'],
      })
      expect(asStat(await run(week)).value).toBe(1)
    })

    test('a change from zero has no ratio; an empty sum is 0 and an empty avg is null', async () => {
      const far = (aggregate: InvoiceAggregate) =>
        stat({
          name: 'far',
          label: 'Far',
          model: Invoice,
          aggregate,
          dateField: 'issued_on',
          periods: ['1d', '7d'],
          compare: true,
        })
      const counted = asStat(await run(far(count()), '7d'))
      expect(counted).toMatchObject({ value: 1, previous: 1, change: 0 })
      const empty = asStat(
        await run(far(sum('total')), '1d', { now: new Date('2020-01-01T00:00:00Z') }),
      )
      expect(empty).toMatchObject({ value: 0, previous: 0, change: null })
      const none = asStat(
        await run(far(avg('total')), '1d', { now: new Date('2020-01-01T00:00:00Z') }),
      )
      expect(none.value).toBeNull()
    })
  })

  describe('trend', () => {
    test('a daily count: one grouped statement, every bucket listed, empty ones 0', async () => {
      const daily = trend({
        name: 'daily',
        label: 'Daily',
        model: Invoice,
        aggregate: count(),
        dateField: 'issued_on',
        interval: 'day',
        periods: ['7d'],
      })
      const data = asTrend(await run(daily))
      expect(data.points.map((p) => p.start.slice(0, 10))).toEqual([
        '2026-11-12',
        '2026-11-13',
        '2026-11-14',
        '2026-11-15',
        '2026-11-16',
        '2026-11-17',
        '2026-11-18',
      ])
      expect(data.points.map((p) => p.value)).toEqual([0, 0, 0, 0, 0, 0, 1])
    })

    test('a weekly sum on a TIMESTAMP column buckets in UTC (Monday weeks)', async () => {
      const weekly = trend({
        name: 'weekly',
        label: 'Weekly',
        model: Invoice,
        aggregate: sum('total'),
        dateField: 'sent_at',
        interval: 'week',
        periods: ['8w'],
      })
      const data = asTrend(await run(weekly))
      const byStart = Object.fromEntries(data.points.map((p) => [p.start.slice(0, 10), p.value]))
      expect(Object.keys(byStart)).toHaveLength(8)
      expect(byStart).toMatchObject({
        '2026-09-28': 100,
        '2026-10-05': 0,
        '2026-10-19': 5,
        '2026-11-09': 20.2,
        '2026-11-16': 10.1,
      })
    })

    test('a long count trend (hundreds of buckets) is one statement too', async () => {
      const hourly = trend({
        name: 'hourly',
        label: 'Hourly',
        model: Invoice,
        aggregate: count(),
        dateField: 'sent_at',
        interval: 'hour',
        periods: ['7d'],
      })
      const data = asTrend(await run(hourly))
      expect(data.points).toHaveLength(168)
      expect(data.points.find((p) => p.start === '2026-11-18T09:00:00.000Z')?.value).toBe(1)
      expect(data.points.reduce((total, p) => total + (p.value ?? 0), 0)).toBe(1)
    })

    test('monthly avg: empty months are null', async () => {
      const monthly = trend({
        name: 'monthly',
        label: 'Monthly',
        model: Invoice,
        aggregate: avg('total'),
        dateField: 'issued_on',
        interval: 'month',
        periods: ['3m'],
      })
      const data = asTrend(await run(monthly))
      expect(data.points.map((p) => [p.start.slice(0, 7), p.value])).toEqual([
        ['2026-09', null],
        ['2026-10', 52.5],
        ['2026-11', 15.15],
      ])
    })
  })

  describe('table', () => {
    test('top N by count, ties by key, NULL group last, truncated flagged', async () => {
      const byStatus = table({
        name: 'by_status',
        label: 'By status',
        model: Invoice,
        aggregate: count(),
        groupBy: 'status',
        limit: 3,
      })
      const data = asTable(await run(byStatus))
      expect(data.rows).toEqual([
        { key: 'paid', value: 2 },
        { key: 'draft', value: 1 },
        { key: 'sent', value: 1 },
      ])
      expect(data.truncated).toBe(true)
      // Declared enum values: not untrusted text.
      expect(data.openKeys).toBeUndefined()
      const byCountry = table({
        name: 'by_country',
        label: 'By country',
        model: Invoice,
        aggregate: count(),
        groupBy: 'country',
      })
      const countries = asTable(await run(byCountry))
      // A string column: the keys are stored text.
      expect(countries.openKeys).toBe(true)
      expect(countries.rows).toEqual([
        { key: 'DE', value: 2 },
        { key: 'FR', value: 1 },
        { key: 'US', value: 1 },
        { key: null, value: 1 },
      ])
    })

    test('sum by country over a period; relation and numeric groups', async () => {
      const revenue = table({
        name: 'revenue',
        label: 'Revenue',
        model: Invoice,
        aggregate: sum('total'),
        groupBy: 'country',
        dateField: 'issued_on',
        periods: ['30d'],
      })
      const data = asTable(await run(revenue))
      expect(data.rows).toEqual([
        { key: 'DE', value: 30.3 },
        { key: 'FR', value: 5 },
      ])
      expect(data.truncated).toBe(false)
      const customers = table({
        name: 'customers',
        label: 'Customers',
        model: Invoice,
        aggregate: count(),
        groupBy: 'customer_id',
      })
      const byCustomer = asTable(await run(customers))
      expect(byCustomer.rows).toEqual([
        { key: '1', value: 2 },
        { key: null, value: 2 },
        { key: '2', value: 1 },
      ])
      // Whole-number ids: not untrusted text.
      expect(byCustomer.openKeys).toBeUndefined()
      const byQuantity = table({
        name: 'by_quantity',
        label: 'By quantity',
        model: Invoice,
        aggregate: count(),
        groupBy: 'quantity',
      })
      expect(asTable(await run(byQuantity)).openKeys).toBeUndefined()
    })

    test('max with NULL-valued groups puts them last', async () => {
      const top = table({
        name: 'top',
        label: 'Top',
        model: Invoice,
        aggregate: max('total'),
        groupBy: 'status',
      })
      const rows = asTable(await run(top)).rows
      expect(rows.at(-1)).toEqual({ key: 'draft', value: null })
      expect(rows[0]).toEqual({ key: 'void', value: 100 })
    })
  })

  test('more groups than maxGroups is refused (422), never truncated; SQL ignores maxRows', async () => {
    const byStatus = table({
      name: 'by_status',
      label: 'By status',
      model: Invoice,
      aggregate: sum('total'),
      groupBy: 'status',
    })
    const error = await run(byStatus, undefined, { maxGroups: 1 }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DashboardsProblem)
    expect((error as DashboardsProblem).code).toBe('payload_too_large')
    // Sums and counts are one statement: no rows are read, so maxRows doesn't apply.
    const all = stat({ name: 'sum', label: 'Sum', model: Invoice, aggregate: sum('total') })
    expect(asStat(await run(all, undefined, { maxRows: 1 })).value).not.toBeNull()
    const counted = stat({ name: 'c', label: 'C', model: Invoice, aggregate: count() })
    expect(asStat(await run(counted, undefined, { maxRows: 1 })).value).toBe(5)
  })

  test('where rows are still read (a record-reading view), more than maxRows is a 422', async () => {
    const all = stat({ name: 'sum', label: 'Sum', model: Invoice, aggregate: sum('total') })
    const view = async (): Promise<boolean> => true
    const error = await run(all, undefined, { maxRows: 2, view }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DashboardsProblem)
    expect((error as DashboardsProblem).code).toBe('payload_too_large')
  })

  test('the other tenant sees only its own rows', async () => {
    const all = stat({ name: 'sum', label: 'Sum', model: Invoice, aggregate: sum('total') })
    expect(asStat(await run(all, undefined, {}, TENANT_B)).value).toBe(1000)
  })
})

describe('hasOpenKeys', () => {
  const column = (role: WidgetColumn['role'], kind: string): WidgetColumn => ({
    name: 'c',
    role,
    kind,
    scale: 0,
  })
  test('string groups always; foreign ids only when a key is not a whole number or UUID', () => {
    expect(hasOpenKeys(column('label', 'string'), [])).toBe(true)
    expect(hasOpenKeys(column('category', 'enum'), [{ key: '<b>', value: 1 }])).toBe(false)
    const numeric = column('numeric', 'decimal')
    expect(
      hasOpenKeys(numeric, [
        { key: '3', value: 1 },
        { key: '-12.50', value: 1 },
        { key: null, value: 1 },
      ]),
    ).toBe(false)
    // Text that SQLite kept in a numeric column is untrusted, as is anything else not a plain
    // number.
    for (const key of ['<b>2</b>', 'abc', '1e+21', '', ' 1', '__proto__'])
      expect(hasOpenKeys(numeric, [{ key, value: 1 }]), key).toBe(true)
    const relation = column('relation', 'foreignId')
    expect(
      hasOpenKeys(relation, [
        { key: '12', value: 1 },
        { key: '0193a0b2-0000-7000-8000-00000000000a', value: 1 },
        { key: null, value: 1 },
      ]),
    ).toBe(false)
    expect(hasOpenKeys(relation, [{ key: 'acme', value: 1 }])).toBe(true)
    expect(hasOpenKeys(relation, [{ key: '__proto__', value: 1 }])).toBe(true)
  })
})

describe('numeric group keys on SQLite, which keeps text written into a numeric column', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await seedInvoices(TENANT_A, [
      { total: '2.50', quantity: 2 },
      { total: '3.00', quantity: 3 },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('plain numbers carry no marker; stored text never reaches a key as a number', async () => {
    const group = (groupBy: 'total' | 'quantity') =>
      table({ name: `by_${groupBy}`, label: 'G', model: Invoice, aggregate: count(), groupBy })
    expect(asTable(await run(group('total'))).openKeys).toBeUndefined()
    expect(asTable(await run(group('quantity'))).openKeys).toBeUndefined()
    await runWithoutTenant('test: text in numeric columns', async () => {
      await connection.run(sql`UPDATE "invoices" SET "total" = '<b>9</b>' WHERE "total" = 3`)
      await connection.run(sql`UPDATE "invoices" SET "quantity" = '<b>9</b>' WHERE "quantity" = 3`)
    })
    // Framework 0.5 refuses such a value when it reads the row (the widget fails closed: logged,
    // 500), so it can't be shown as a number. Should a framework ever hand it through, the key
    // fails the number pattern and the result is marked `openKeys` (see `hasOpenKeys` above).
    for (const groupBy of ['total', 'quantity'] as const)
      await expect(run(group(groupBy)), groupBy).rejects.toBeInstanceOf(TypeError)
  })
})
